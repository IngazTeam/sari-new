import { sendMerchantWhatsApp } from '../channels/whatsapp/service';
import { whatsAppEventEffectKey } from '../channels/whatsapp/effect-key';
import type { SendMerchantWhatsAppInput } from '../channels/whatsapp/types';
import { persistInboundReplyPlan } from './inbound-jobs';
import { currentInboundExecution } from './inbound-context';
import { getPool } from '../db/connection';
import { stageInteraction, finishInteractionDelivery } from '../ai/interaction-jobs';
import { ReplyReservationConflict, ordinaryReplyDigest } from '../ai/reply-reservation';
import { assertReplyMediaProvenance } from './reply-media-provenance';
import { splitIntoHumanBubbles } from './human-presence';
import { enqueueScheduledReply, isScheduledReplyWorkerActive } from './scheduled-reply-worker';

export type ReplyPlan = {
  version: 1 | 2;
  conversationId: number;
  incomingMessageId?: number;
  ownershipVersion?: number;
  crmContext?: import('../integrations/byaan-crm-context').CrmContextProof;
  effects: SendMerchantWhatsAppInput[];
};

export function buildReplyPlan(input: {
  merchantId: number; instanceId: number; providerAccount: string; eventId: string;
  conversationId: number; incomingMessageId?: number; to: string; text: string; welcome?: string;
  ownershipVersion?: number;
  humanMultiBubble?: boolean;
  quotedMessageId?: string;
  media?: Array<{ promotionGuard?: SendMerchantWhatsAppInput['promotionGuard']; type: 'image' | 'document' | 'audio'; url: string; caption?: string; fileName?: string }>;
}): ReplyPlan {
  const effects: SendMerchantWhatsAppInput[] = [];
  let quotedApplied = false;
  const add = (
    name: string,
    request: Pick<SendMerchantWhatsAppInput, 'kind' | 'text' | 'mediaUrl' | 'fileName' | 'promotionGuard'>,
    allowQuote = false,
  ) => {
    const quoteField = allowQuote && input.quotedMessageId && !quotedApplied
      ? { quotedMessageId: input.quotedMessageId }
      : {};
    if (allowQuote && input.quotedMessageId && !quotedApplied) {
      quotedApplied = true;
    }
    effects.push({ ...request, ...quoteField, to: input.to, merchantId: input.merchantId, instanceRecordId: input.instanceId,
      idempotencyKey: request.promotionGuard?whatsAppEventEffectKey(input.merchantId, input.providerAccount, input.eventId, name).replace('event:v1:','promotion:v1:'):whatsAppEventEffectKey(input.merchantId, input.providerAccount, input.eventId, name) });
  };
  const addText = (name: string, text: string, allowQuote = false) => {
    if (!text.trim()) return;
    let offset = 0;
    let index = 0;
    while (offset < text.length) {
      let end = Math.min(offset + 4096, text.length);
      // Never split the UTF-16 surrogate pair of an emoji between messages.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      add(index === 0 ? name : `${name}_${index}`, { kind: 'text', text: text.slice(offset, end) }, allowQuote && index === 0);
      offset = end; index++;
    }
  };
  addText('welcome', input.welcome || '', false);
  const bubbles = input.humanMultiBubble ? splitIntoHumanBubbles(input.text) : [input.text];
  if (bubbles.length > 1) {
    bubbles.forEach((bubble, idx) => {
      addText(idx === 0 ? 'reply' : `reply_b${idx}`, bubble, idx === 0);
    });
  } else {
    addText('reply', bubbles[0] ?? input.text, true);
  }
  for (const [index, media] of Array.from((input.media || []).entries())) {
    const kind = media.type === 'image' ? 'image' : media.type === 'audio' ? 'audio' : 'document';
    const fileName = kind === 'audio' ? (media.fileName || 'voice-reply.ogg') : media.fileName;
    add(`media_${index}`, { kind,
      mediaUrl: media.url, text: media.caption, fileName,...media.promotionGuard?{promotionGuard:media.promotionGuard}:{} }, !quotedApplied);
  }
  if (!effects.length) throw new Error('Empty reply plan');
  const context=currentInboundExecution();
  const proof=context?.merchantId===input.merchantId&&context.crmContext?.conversation_id===input.conversationId?context.crmContext:undefined;
  return { version: 2, conversationId: input.conversationId, incomingMessageId: input.incomingMessageId, ownershipVersion: input.ownershipVersion ?? 0, effects,...(proof?{crmContext:proof}:{}) };
}

export async function humanOwnsConversation(merchantId: number, conversationId: number): Promise<boolean> {
  const pool = await getPool();
  if (!pool) throw new Error('Conversation authority unavailable');
  const [rows] = await pool.execute<any[]>(
    `SELECT human_takeover AS humanTakeover FROM conversations WHERE id = ? AND merchantId = ?`, [conversationId, merchantId],
  );
  if (rows.length !== 1) throw new Error('Reply conversation tenant mismatch');
  // Use database UTC; a missing/manual expiry keeps human ownership active.
  if (!rows[0].humanTakeover) return false;
  const [active] = await pool.execute<any[]>(
    `SELECT id FROM conversations WHERE id = ? AND merchantId = ? AND human_takeover = 1
      AND (human_expires_at IS NULL OR human_expires_at > UTC_TIMESTAMP())`, [conversationId, merchantId],
  );
  return active.length > 0;
}

export type ReplyDispatchOptions = {
  humanPacing?: boolean;
  onBeforeBubble?: () => Promise<void> | void;
  allowScheduledDispatch?: boolean;
  responseText?: string;
  typingTarget?: string | null;
};

export async function dispatchReplyPlan(
  plan: ReplyPlan,
  delayMsOrOptions: number | ReplyDispatchOptions = 0,
  maybeOptions?: ReplyDispatchOptions,
): Promise<'sent' | 'scheduled' | 'human_takeover' | 'reply_reserved'> {
  const delayMs = typeof delayMsOrOptions === 'number' ? delayMsOrOptions : 0;
  const options = typeof delayMsOrOptions === 'object' ? delayMsOrOptions : maybeOptions;
  await persistInboundReplyPlan(plan);
  try { await stageInteraction(plan); }
  catch (error) { if (error instanceof ReplyReservationConflict) return 'reply_reserved'; throw error; }
  assertReplyMediaProvenance(plan);
  // Plans persisted before ownership versioning cannot prove that their context is still current.
  if (!Number.isSafeInteger(plan.ownershipVersion) || plan.ownershipVersion! < 0) {
    await finishInteractionDelivery(plan, false); return 'human_takeover';
  }
  const delay = Math.max(0, Math.min(60_000, delayMs));
  const textEffectCount = plan.effects.filter(e => e.kind === 'text').length;
  const allowInterBubblePacing = delay > 0 || Boolean(options?.humanPacing);
  const execution = currentInboundExecution();
  if (
    options?.allowScheduledDispatch
    && isScheduledReplyWorkerActive()
    && (delay > 0 || (allowInterBubblePacing && textEffectCount > 1))
    && execution
  ) {
    await execution.assertOwned();
    if (await humanOwnsConversation(plan.effects[0].merchantId, plan.conversationId)) {
      await finishInteractionDelivery(plan, false);
      return 'human_takeover';
    }
    await enqueueScheduledReply({
      merchantId: execution.merchantId,
      instanceId: execution.instanceId,
      conversationId: plan.conversationId,
      incomingMessageId: plan.incomingMessageId,
      inboundJobId: execution.id,
      inboundLeaseToken: execution.token,
      partitionKey: execution.partitionKey,
      eventKey: execution.eventKey,
      plan,
      responseText: options.responseText ?? plan.effects.filter(e => e.kind === 'text').map(e => e.text || '').join('\n'),
      typingTarget: options.typingTarget ?? plan.effects[0]?.to ?? null,
      humanPacing: allowInterBubblePacing,
      delayMs: delay,
    });
    return 'scheduled';
  }
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  for (let i = 0; i < plan.effects.length; i++) {
    const effect = plan.effects[i];
    if (i > 0 && allowInterBubblePacing && textEffectCount > 1 && effect.kind === 'text') {
      if (options?.onBeforeBubble) {
        await Promise.resolve(options.onBeforeBubble()).catch(() => undefined);
      }
      const interBubbleMs = 1500 + Math.floor(Math.random() * 1001);
      await new Promise(resolve => setTimeout(resolve, interBubbleMs));
    }
    const context = currentInboundExecution();
    if (context) await context.assertOwned();
    if (await humanOwnsConversation(effect.merchantId, plan.conversationId)) {
      await finishInteractionDelivery(plan, false);
      return 'human_takeover';
    }
    const replyGuard = { conversationId: plan.conversationId, incomingMessageId: plan.incomingMessageId, version: plan.ownershipVersion ?? 0,
      reservationDigest: ordinaryReplyDigest(plan), ...(plan.crmContext?{crmContext:plan.crmContext}:{}) };
    const { canSendConversationReply } = await import('../ai/conversation-handoff');
    if (!await canSendConversationReply((await getPool())!, effect.merchantId, replyGuard, effect.to)) {
      await finishInteractionDelivery(plan, false); return 'human_takeover';
    }
    const result = await sendMerchantWhatsApp({ ...effect, replyGuard });
    if (result.errorCode === 'conversation_superseded') { await finishInteractionDelivery(plan, false); return 'human_takeover'; }
    if (!result.accepted) throw new Error('Reply effect requires delivery review');
  }
  await finishInteractionDelivery(plan, true);
  return 'sent';
}
