import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { getPool } from '../db/connection';
import { createMessage, getWhatsAppInstanceById } from '../db';
import { assertRuntimeSchema } from '../db/schema-readiness';
import { sendMerchantWhatsApp } from '../channels/whatsapp/service';
import { canSendConversationReply } from '../ai/conversation-handoff';
import { finishInteractionDelivery } from '../ai/interaction-jobs';
import { ordinaryReplyDigest } from '../ai/reply-reservation';
import { markGreenApiLiveReplyActive, resolveGreenApiBaseUrl } from '../whatsapp/green-api-safety';
import { InboundLeaseLostError } from './inbound-jobs';
import { humanOwnsConversation, type ReplyPlan } from './reply-plan';

export const SCHEDULED_REPLY_LEASE_SECONDS = 45;

const SUPPRESSED_DELIVERY_ERROR_CODES = new Set([
  'conversation_superseded',
  'salla_cart_superseded',
  'byaan_enrollment_superseded',
  'byaan_checkout_superseded',
  'reply_media_review_required',
]);

let scheduledReplyWorkerActive = false;

export function isScheduledReplyWorkerActive(): boolean {
  return scheduledReplyWorkerActive;
}

export function setScheduledReplyWorkerActiveForTest(active: boolean): void {
  scheduledReplyWorkerActive = Boolean(active);
}

export async function assertScheduledReplySchema(): Promise<void> {
  await assertRuntimeSchema('scheduled WhatsApp replies', [{
    table: 'whatsapp_scheduled_replies',
    columns: [
      'merchant_id',
      'instance_id',
      'conversation_id',
      'partition_key',
      'event_key',
      'reply_plan_json',
      'response_text',
      'effect_index',
      'human_pacing',
      'status',
      'next_dispatch_at',
      'lease_token',
      'lease_until',
    ],
    uniqueIndexes: [{ name: 'uq_scheduled_reply_event', columns: ['event_key'] }],
  }]);
}

export type ScheduledReplyJob = RowDataPacket & {
  id: number;
  merchant_id: number;
  instance_id: number;
  conversation_id: number;
  incoming_message_id: number | null;
  inbound_job_id: number | null;
  partition_key: string;
  event_key: string;
  reply_plan_json: ReplyPlan | string;
  response_text: string;
  typing_target: string | null;
  effect_index: number;
  human_pacing: number;
  status: 'scheduled' | 'sending' | 'completed' | 'suppressed' | 'review';
  next_dispatch_at: string | Date;
  lease_token: string | null;
  lease_until: string | Date | null;
  attempts: number;
  last_error: string | null;
  created_at?: string | Date;
};

export type EnqueueScheduledReplyInput = {
  merchantId: number;
  instanceId: number;
  conversationId: number;
  incomingMessageId?: number;
  inboundJobId?: number;
  inboundLeaseToken?: string;
  partitionKey: string;
  eventKey: string;
  plan: ReplyPlan;
  responseText: string;
  typingTarget?: string | null;
  humanPacing: boolean;
  delayMs: number;
};

function parsePlan(raw: unknown): ReplyPlan | null {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Array.isArray((parsed as ReplyPlan).effects) || (parsed as ReplyPlan).effects.length === 0) {
      return null;
    }
    return parsed as ReplyPlan;
  } catch {
    return null;
  }
}

export async function enqueueScheduledReply(
  input: EnqueueScheduledReplyInput,
): Promise<{ id: number; duplicate: boolean }> {
  const pool = await getPool();
  if (!pool) throw new Error('Scheduled reply database unavailable');

  const clampedDelayMs = Math.max(0, Math.min(60_000, Math.round(Number(input.delayMs) || 0)));
  const insertSql = `INSERT INTO whatsapp_scheduled_replies (
       merchant_id, instance_id, conversation_id, incoming_message_id, inbound_job_id,
       partition_key, event_key, reply_plan_json, response_text, typing_target,
       effect_index, human_pacing, status, next_dispatch_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'scheduled', TIMESTAMPADD(MICROSECOND, ? * 1000, UTC_TIMESTAMP(3)))`;
  const insertParams = [
    input.merchantId,
    input.instanceId,
    input.conversationId,
    input.incomingMessageId ?? null,
    input.inboundJobId ?? null,
    input.partitionKey,
    input.eventKey,
    JSON.stringify(input.plan),
    input.responseText,
    input.typingTarget ?? null,
    input.humanPacing ? 1 : 0,
    clampedDelayMs,
  ];

  // Atomic inbound-lease verification + enqueue when triggered from a leased inbound job
  if (input.inboundJobId && input.inboundLeaseToken && typeof pool.getConnection === 'function') {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [ownedRows] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM whatsapp_inbound_jobs
          WHERE id = ? AND lease_token = ? AND status = 'running' AND lease_until > UTC_TIMESTAMP(3)
          FOR UPDATE`,
        [input.inboundJobId, input.inboundLeaseToken],
      );
      if (ownedRows.length !== 1) {
        await connection.rollback();
        throw new InboundLeaseLostError();
      }
      try {
        const [result] = await connection.execute<any>(insertSql, insertParams);
        await connection.commit();
        return { id: Number(result.insertId), duplicate: false };
      } catch (error: any) {
        if (error?.code !== 'ER_DUP_ENTRY') {
          await connection.rollback();
          throw error;
        }
        const [rows] = await connection.execute<RowDataPacket[]>(
          'SELECT id FROM whatsapp_scheduled_replies WHERE event_key = ? LIMIT 1',
          [input.eventKey],
        );
        await connection.commit();
        if (!rows.length) throw error;
        return { id: Number(rows[0].id), duplicate: true };
      }
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  try {
    const [result] = await pool.execute<any>(insertSql, insertParams);
    return { id: Number(result.insertId), duplicate: false };
  } catch (error: any) {
    if (error?.code !== 'ER_DUP_ENTRY') throw error;
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT id FROM whatsapp_scheduled_replies WHERE event_key = ? LIMIT 1',
      [input.eventKey],
    );
    if (!rows.length) throw error;
    return { id: Number(rows[0].id), duplicate: true };
  }
}

export async function claimDueScheduledReply(): Promise<ScheduledReplyJob | null> {
  const pool = await getPool();
  if (!pool) return null;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<ScheduledReplyJob[]>(
      `SELECT sr.*
         FROM whatsapp_scheduled_replies sr
        WHERE sr.status = 'scheduled'
          AND sr.next_dispatch_at <= UTC_TIMESTAMP(3)
          AND NOT EXISTS (
            SELECT 1
              FROM whatsapp_scheduled_replies earlier
             WHERE earlier.partition_key = sr.partition_key
               AND (
                 earlier.status IN ('sending', 'review')
                 OR (earlier.status = 'scheduled' AND earlier.id < sr.id)
               )
          )
          AND NOT EXISTS (
            SELECT 1
              FROM whatsapp_inbound_jobs ij
             WHERE ij.partition_key = sr.partition_key
               AND ij.status IN ('running', 'review')
          )
        ORDER BY sr.next_dispatch_at ASC, sr.id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
    );
    if (!rows.length) {
      await connection.commit();
      return null;
    }

    const job = rows[0];
    const leaseToken = randomUUID();
    await connection.execute(
      `UPDATE whatsapp_scheduled_replies
          SET status = 'sending',
              lease_token = ?,
              lease_until = TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)),
              attempts = attempts + 1
        WHERE id = ?`,
      [leaseToken, SCHEDULED_REPLY_LEASE_SECONDS, job.id],
    );
    await connection.commit();

    job.lease_token = leaseToken;
    const parsedPlan = parsePlan(job.reply_plan_json);
    if (parsedPlan) {
      job.reply_plan_json = parsedPlan;
    }
    return job;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function assertScheduledReplyLeaseOwned(
  pool: NonNullable<Awaited<ReturnType<typeof getPool>>>,
  jobId: number,
  leaseToken: string | null,
): Promise<boolean> {
  if (!leaseToken) return false;
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT id FROM whatsapp_scheduled_replies
      WHERE id = ? AND lease_token = ? AND status = 'sending' AND lease_until > UTC_TIMESTAMP(3)
      LIMIT 1`,
    [jobId, leaseToken],
  );
  return rows.length === 1;
}

async function markScheduledReplyTerminal(
  jobId: number,
  leaseToken: string | null,
  status: 'suppressed' | 'review',
  lastError: string | null,
): Promise<boolean> {
  const pool = await getPool();
  if (!pool || !leaseToken) return false;
  const [res] = await pool.execute<any>(
    `UPDATE whatsapp_scheduled_replies
        SET status = ?,
            last_error = ?,
            lease_token = NULL,
            lease_until = NULL
      WHERE id = ? AND lease_token = ? AND status = 'sending' AND lease_until > UTC_TIMESTAMP(3)`,
    [status, lastError, jobId, leaseToken],
  );
  return Number(res?.affectedRows || 0) === 1;
}

async function persistDeliveredScheduledBubbles(
  pool: NonNullable<Awaited<ReturnType<typeof getPool>>>,
  job: ScheduledReplyJob,
  plan: ReplyPlan,
  deliveredCount: number,
  activeInstance: any,
): Promise<void> {
  if (deliveredCount <= 0) return;
  const deliveredEffects = plan.effects.slice(0, deliveredCount);
  const fullDelivery = deliveredCount >= plan.effects.length;
  const content = fullDelivery
    ? job.response_text
    : deliveredEffects
      .map((e) => e.text || (e.kind !== 'text' ? `[${e.kind}]` : ''))
      .filter(Boolean)
      .join('\n') || job.response_text;

  const firstEffect = deliveredEffects[0];
  const hasText = deliveredEffects.some((e) => e.kind === 'text');
  const messageType: 'text' | 'image' | 'voice' | 'document' = hasText
    ? 'text'
    : firstEffect?.kind === 'image'
      ? 'image'
      : firstEffect?.kind === 'audio'
        ? 'voice'
        : firstEffect?.kind === 'document'
          ? 'document'
          : 'text';

  try {
    const savedOutgoingMsg = await createMessage({
      conversationId: plan.conversationId,
      direction: 'outgoing',
      senderType: 'assistant',
      messageType,
      content,
      crmPurpose: 'service',
      voiceUrl: null,
      isProcessed: 1,
      aiResponse: content,
    });

    const effectKeys = deliveredEffects.map((e) => e.idempotencyKey).filter(Boolean);
    if (savedOutgoingMsg?.id && effectKeys.length > 0) {
      try {
        const placeholders = effectKeys.map(() => '?').join(',');
        await pool.execute(
          `UPDATE whatsapp_message_deliveries
              SET message_id = ?
            WHERE merchant_id = ? AND idempotency_key IN (${placeholders}) AND message_id IS NULL`,
          [savedOutgoingMsg.id, Number(job.merchant_id), ...effectKeys],
        );
      } catch {
        // Best-effort delivery correlation
      }
    }

    if (plan.incomingMessageId) {
      await pool.execute(
        'UPDATE messages SET isProcessed = 1 WHERE id = ? AND conversationId = ?',
        [plan.incomingMessageId, plan.conversationId],
      );
    }

    // Record Delivery Monitor telemetry matching greenapi.ts
    try {
      const { logDelivery } = await import('../routers-monitor');
      const createdAtMs = job.created_at ? new Date(job.created_at).getTime() : Date.now();
      const elapsedMs = Number.isFinite(createdAtMs) ? Math.max(0, Date.now() - createdAtMs) : 0;
      logDelivery({
        merchantId: Number(job.merchant_id),
        instanceId: String(activeInstance?.instanceId || job.instance_id),
        customerPhone: String(firstEffect?.to || job.typing_target || ''),
        customerName: undefined,
        messageType: messageType === 'voice' ? 'voice' : messageType === 'image' ? 'image' : 'text',
        status: 'delivered',
        responseTimeMs: elapsedMs,
        source: 'webhook',
      });
    } catch {
      // Best-effort telemetry
    }
  } catch (bookkeepingError) {
    console.error('[ScheduledReplyWorker] Post-send bookkeeping error (message WAS delivered):', bookkeepingError);
  }
}

export async function processScheduledReplyJob(
  job: ScheduledReplyJob,
): Promise<'completed' | 'rescheduled' | 'suppressed' | 'review'> {
  const pool = await getPool();
  if (!pool) throw new Error('Scheduled reply database unavailable');

  const plan = parsePlan(job.reply_plan_json);
  const effectIndex = Number(job.effect_index ?? 0);

  if (
    !plan
    || !Number.isSafeInteger(effectIndex)
    || effectIndex < 0
    || effectIndex >= plan.effects.length
    || !Number.isSafeInteger(plan.ownershipVersion)
    || Number(plan.ownershipVersion) < 0
  ) {
    await markScheduledReplyTerminal(job.id, job.lease_token, 'suppressed', 'invalid_reply_plan');
    if (plan?.effects?.[0]) {
      await finishInteractionDelivery(plan, false).catch(() => undefined);
    }
    return 'suppressed';
  }

  const effect = plan.effects[effectIndex];

  // Strict cross-tenant & identity invariant check across job row and reply plan
  const jobMerchantId = Number(job.merchant_id);
  const jobInstanceId = Number(job.instance_id);
  const jobConversationId = Number(job.conversation_id);
  const jobIncomingMessageId = job.incoming_message_id ?? null;
  if (
    Number(effect.merchantId) !== jobMerchantId
    || Number(plan.conversationId) !== jobConversationId
    || (effect.instanceRecordId !== undefined && Number(effect.instanceRecordId) !== jobInstanceId)
    || (plan.incomingMessageId ?? null) !== jobIncomingMessageId
  ) {
    await markScheduledReplyTerminal(job.id, job.lease_token, 'suppressed', 'tenant_mismatch');
    return 'suppressed';
  }

  const replyGuard = {
    conversationId: plan.conversationId,
    incomingMessageId: plan.incomingMessageId,
    version: plan.ownershipVersion ?? 0,
    reservationDigest: ordinaryReplyDigest(plan),
    ...(plan.crmContext ? { crmContext: plan.crmContext } : {}),
  };

  // Load instance (tenant-validated) for live-reply priority, typing pulse, and telemetry
  let activeInstance: any = null;
  try {
    const candidate = await getWhatsAppInstanceById(jobInstanceId);
    if (candidate && Number(candidate.merchantId) === jobMerchantId && candidate.status === 'active') {
      activeInstance = candidate;
    }
  } catch {
    // Non-blocking instance lookup
  }

  const finalizeSuppressed = async (reason: string): Promise<'suppressed'> => {
    const transitioned = await markScheduledReplyTerminal(job.id, job.lease_token, 'suppressed', reason);
    if (transitioned) {
      if (effectIndex > 0) {
        // Earlier bubble(s) WERE delivered before later bubble was suppressed — persist what was sent
        await persistDeliveredScheduledBubbles(pool, job, plan, effectIndex, activeInstance);
        await finishInteractionDelivery(plan, true).catch(() => undefined);
      } else {
        await finishInteractionDelivery(plan, false).catch(() => undefined);
      }
    }
    return 'suppressed';
  };

  // Re-verify human ownership and reply guard directly from DB (never relying on AsyncLocalStorage)
  const ownedByHuman = await humanOwnsConversation(effect.merchantId, plan.conversationId);
  if (ownedByHuman) {
    return finalizeSuppressed('human_takeover');
  }

  const canSend = await canSendConversationReply(pool, effect.merchantId, replyGuard, effect.to);
  if (!canSend) {
    return finalizeSuppressed('human_takeover');
  }

  // Verify lease is still valid right before touching external WhatsApp provider
  const stillOwned = await assertScheduledReplyLeaseOwned(pool, job.id, job.lease_token);
  if (!stillOwned) {
    return 'review';
  }

  if (activeInstance && (activeInstance.provider || 'green_api') === 'green_api' && activeInstance.instanceId) {
    markGreenApiLiveReplyActive(activeInstance.instanceId);
  }

  let result: Awaited<ReturnType<typeof sendMerchantWhatsApp>>;
  try {
    result = await sendMerchantWhatsApp({ ...effect, replyGuard });
  } catch {
    // Provider transport / uncertain state error — transition immediately to fail-closed review without 45s stall
    const transitioned = await markScheduledReplyTerminal(job.id, job.lease_token, 'review', 'delivery_outcome_unknown');
    if (transitioned && effectIndex > 0) {
      await persistDeliveredScheduledBubbles(pool, job, plan, effectIndex, activeInstance);
    }
    return 'review';
  }

  if (result.errorCode && SUPPRESSED_DELIVERY_ERROR_CODES.has(result.errorCode)) {
    return finalizeSuppressed(result.errorCode);
  }

  if (!result.accepted) {
    // Uncertain / unaccepted delivery: fail closed to 'review' and keep ai_interaction_jobs waiting_delivery
    const transitioned = await markScheduledReplyTerminal(job.id, job.lease_token, 'review', 'delivery_review_required');
    if (transitioned && effectIndex > 0) {
      await persistDeliveredScheduledBubbles(pool, job, plan, effectIndex, activeInstance);
    }
    return 'review';
  }

  const nextIndex = effectIndex + 1;
  if (nextIndex < plan.effects.length) {
    const nextEffect = plan.effects[nextIndex];
    const totalTextEffects = plan.effects.filter((e) => e.kind === 'text').length;
    const isHumanPacing = Boolean(job.human_pacing);

    if (
      isHumanPacing
      && nextEffect?.kind === 'text'
      && job.typing_target
      && activeInstance
      && (activeInstance.provider || 'green_api') === 'green_api'
    ) {
      try {
        const { sendTypingWithCredentials } = await import('../whatsapp');
        await sendTypingWithCredentials(
          activeInstance.instanceId,
          activeInstance.token,
          resolveGreenApiBaseUrl(activeInstance.apiUrl),
          job.typing_target,
          { typingTime: 4000, typingType: 'text' },
        );
      } catch {
        // Non-blocking typing indicator
      }
    }

    const interBubbleMs =
      isHumanPacing && nextEffect?.kind === 'text' && totalTextEffects > 1
        ? 1500 + Math.floor(Math.random() * 1001)
        : 0;

    const [rescheduleRes] = await pool.execute<any>(
      `UPDATE whatsapp_scheduled_replies
          SET effect_index = ?,
              status = 'scheduled',
              next_dispatch_at = TIMESTAMPADD(MICROSECOND, ? * 1000, UTC_TIMESTAMP(3)),
              lease_token = NULL,
              lease_until = NULL
        WHERE id = ? AND lease_token = ? AND status = 'sending' AND lease_until > UTC_TIMESTAMP(3)`,
      [nextIndex, interBubbleMs, job.id, job.lease_token],
    );
    if (Number(rescheduleRes?.affectedRows || 0) !== 1) {
      console.error('[ScheduledReplyWorker] Lease lost before reschedule; row retained for review');
      return 'review';
    }
    return 'rescheduled';
  }

  // Final effect delivered — atomically transition to completed and run bookkeeping once
  const [completeRes] = await pool.execute<any>(
    `UPDATE whatsapp_scheduled_replies
        SET status = 'completed',
            effect_index = ?,
            lease_token = NULL,
            lease_until = NULL
      WHERE id = ? AND lease_token = ? AND status = 'sending' AND lease_until > UTC_TIMESTAMP(3)`,
    [nextIndex, job.id, job.lease_token],
  );

  if (Number(completeRes?.affectedRows || 0) === 1) {
    await persistDeliveredScheduledBubbles(pool, job, plan, nextIndex, activeInstance);
    await finishInteractionDelivery(plan, true).catch(() => undefined);
    return 'completed';
  }

  console.error('[ScheduledReplyWorker] Lease lost on final completion; row retained for review');
  return 'review';
}

export async function recoverExpiredScheduledReplies(): Promise<number> {
  const pool = await getPool();
  if (!pool) return 0;
  const [res] = await pool.execute<any>(
    `UPDATE whatsapp_scheduled_replies
        SET status = 'review',
            last_error = 'worker_interrupted',
            lease_token = NULL,
            lease_until = NULL
      WHERE status = 'sending' AND lease_until < UTC_TIMESTAMP(3)`,
  );
  return Number(res?.affectedRows || 0);
}

export async function startScheduledReplyWorker(options?: {
  concurrency?: number;
  primaryWorker?: boolean;
}): Promise<() => Promise<void>> {
  const concurrency = Math.max(1, Math.min(16, Number(options?.concurrency ?? 6)));
  const primaryWorker = options?.primaryWorker ?? true;

  await assertScheduledReplySchema();
  scheduledReplyWorkerActive = true;

  let stopped = false;
  let pollingPromise: Promise<void> | undefined;
  const inFlight = new Set<Promise<void>>();

  const pump = () => {
    if (stopped || pollingPromise) return;
    pollingPromise = (async () => {
      try {
        while (!stopped && inFlight.size < concurrency) {
          const job = await claimDueScheduledReply();
          if (!job) break;
          const task: Promise<void> = processScheduledReplyJob(job)
            .then(() => undefined)
            .catch(async (err) => {
              console.error('[ScheduledReplyWorker] Job processing error:', err?.message || err);
              await markScheduledReplyTerminal(job.id, job.lease_token, 'review', 'processing_error').catch(() => undefined);
            })
            .finally(() => {
              inFlight.delete(task);
            });
          inFlight.add(task);
        }
      } catch (err: any) {
        console.error('[ScheduledReplyWorker] Poll error:', err?.message || err);
      } finally {
        pollingPromise = undefined;
      }
    })();
  };

  const pollTimer = setInterval(pump, 400);
  pollTimer.unref();

  let recoveryTimer: NodeJS.Timeout | undefined;
  if (primaryWorker) {
    recoveryTimer = setInterval(() => {
      if (!stopped) {
        void recoverExpiredScheduledReplies().catch(() => undefined);
      }
    }, 30_000);
    recoveryTimer.unref();
  }

  return async () => {
    stopped = true;
    scheduledReplyWorkerActive = false;
    clearInterval(pollTimer);
    if (recoveryTimer) clearInterval(recoveryTimer);
    await pollingPromise;
    await Promise.allSettled(Array.from(inFlight));
  };
}
