import { quotedEscalationMessageId, merchantReplyText } from '../ai/escalation-relay';
import { transitionConversationOwnership } from '../ai/conversation-handoff';
import { applyWhatsAppOwnershipCommand, explicitOwnershipCommand, isUnquotedManualText } from '../ai/whatsapp-ownership-command';
/**
 * Green API Webhook Handler
 * Receives incoming WhatsApp messages and processes them with Sari AI
 */

import { manualMessageExternalId } from '../messaging/manual-message-identity';
import {
  createConversation,
  createMessage,
  DuplicateMessageError,
  findQuotedMessageTextByExternalId,
  getActiveSubscriptionByMerchantId,
  getBotSettings,
  getConversationByMerchantAndLid,
  getConversationByMerchantAndPhone,
  getMessagesByConversationId,
  getPool,
  getWhatsAppInstanceByInstanceId,
  getWhatsAppInstancesByMerchantId,
  shouldBotRespond,
  updateConversation,
} from '../db';
import type { CustomerProfile } from '../db/customer-intelligence';
import { sendMessageWithCredentials } from '../whatsapp';
import { currentInboundExecution } from '../messaging/inbound-context';
import { InboundBusinessLimitError, type InboundProcessingResult } from '../messaging/inbound-outcome';
import { whatsAppEffectKey, whatsAppEventEffectKey } from '../channels/whatsapp/effect-key';
import {
  isGreenApiYellowCardBlockedPersistent,
  markGreenApiLiveReplyActive,
  resolveGreenApiBaseUrl,
  triggerGreenApiYellowCardBreaker,
} from '../whatsapp/green-api-safety';
import { inboundEventKey } from '../messaging/message-identity';
import { scheduleGreenMediaArchiveToSpaces } from '../whatsapp/media-archive';
import { chatWithSari } from '../ai/sari-personality';
import { processVoiceMessage, hasReachedVoiceLimit, incrementVoiceMessageUsage } from '../ai/voice-handler';
import { extractKeywordsFromMessage } from '../ai/keyword-extraction';
import { logDelivery } from '../routers-monitor';
import {
  hasReachedConversationLimit,
  hasReachedMessageLimit,
  incrementConversationUsage,
} from '../usage-tracking';

interface WebhookResult extends InboundProcessingResult {
  message: string;
}

/**
 * Green API Webhook payload types
 */
interface GreenAPIWebhookPayload {
  typeWebhook: string;
  instanceData: {
    idInstance: number;
    wid: string;
    typeInstance: string;
  };
  timestamp: number;
  idMessage: string;
  sourceProvider?: 'green_api' | 'meta_cloud';
  sourceMessageType?: 'text' | 'interactive';
  senderData: {
    chatId: string;
    chatName?: string;
    sender: string;
    senderName?: string;
  };
  messageData: {
    typeMessage: 'textMessage' | 'imageMessage' | 'videoMessage' | 'documentMessage' | 'audioMessage' | 'voiceMessage' | 'contactMessage' | 'locationMessage' | 'quotedMessage' | 'extendedTextMessage' | 'buttonsResponseMessage' | 'templateButtonsReplyMessage' | 'listResponseMessage' | 'interactiveButtonsResponse';
    textMessageData?: {
      textMessage: string;
    };
    extendedTextMessageData?: {
      text: string;
      // GreenAPI: list of mentioned JIDs (e.g. ["966501234567@c.us"])
      mentionedJidList?: string[];
    };
    quotedMessage?: {
      stanzaId: string;
      participant: string;
      typeMessage: string;
    };
    buttonsResponseMessage?: {
      selectedButtonId?: string;
      selectedButtonText?: string;
    };
    templateButtonReplyMessage?: {
      selectedId?: string;
      selectedDisplayText?: string;
    };
    listResponseMessage?: {
      title?: string;
      singleSelectReply?: string;
    };
    interactiveButtonsResponse?: {
      selectedId?: string;
      selectedDisplayText?: string;
    };
    // Green API puts file URLs in fileMessageData for voice/audio/image/video/document
    fileMessageData?: {
      downloadUrl?: string;
      mimeType?: string;
      fileName?: string;
      jpegThumbnail?: string;
      caption?: string;
    };
    downloadUrl?: string;
    caption?: string;
    fileName?: string;
    jpegThumbnail?: string;
  };
}

/**
 * Extract phone number from chatId (format: 966501234567@c.us)
 */
function extractPhoneNumber(chatId: string): string {
  if (chatId.endsWith('@lid')) return chatId;
  return chatId.split('@')[0];
}

function resolveInboundCustomerIdentity(payload: GreenAPIWebhookPayload, groupChatId: string | null): {
  customerPhone: string;
  chatJid: string;
  customerLid?: string;
} {
  const rawChatId = String(payload.senderData.chatId || '');
  if (groupChatId) {
    return {
      customerPhone: extractPhoneNumber(payload.senderData.sender || rawChatId),
      chatJid: rawChatId,
    };
  }
  if (rawChatId.endsWith('@lid')) {
    const senderPN = String((payload.senderData as any).senderPN || '').trim();
    const sender = String(payload.senderData.sender || '').trim();
    for (const candidate of [senderPN, sender]) {
      if (candidate && /@(?:c\.us|s\.whatsapp\.net)$/.test(candidate)) {
        const digits = candidate.split('@')[0].replace(/\D/g, '');
        if (digits.length >= 7 && digits.length <= 15) {
          return {
            customerPhone: digits,
            chatJid: rawChatId,
            customerLid: rawChatId,
          };
        }
      }
    }
    return {
      customerPhone: rawChatId,
      chatJid: rawChatId,
      customerLid: rawChatId,
    };
  }
  return {
    customerPhone: extractPhoneNumber(rawChatId),
    chatJid: rawChatId,
  };
}

function extractQuotedStanzaId(payload: GreenAPIWebhookPayload): string | null {
  const md: any = payload?.messageData;
  const raw = md?.extendedTextMessageData?.stanzaId
    || md?.quotedMessage?.stanzaId
    || md?.extendedTextMessageData?.quotedMessage?.stanzaId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/**
 * Sanitize text before injecting into AI prompts — prevents prompt injection.
 * Mirrors sari-personality.ts sanitizeForPrompt but accessible locally.
 */
function sanitizeForPrompt(text: string): string {
  if (!text) return '';
  const normalized = text.normalize('NFKC');
  return normalized
    .replace(/ignore\s+(all\s+)?(previous|above|prior)\s+(instructions|prompts|rules)/gi, '[filtered]')
    .replace(/\b(system|assistant|user)\s*:/gi, '[role]:')
    .replace(/you\s+are\s+now\s+/gi, '[filtered] ')
    .replace(/forget\s+(everything|all|your)/gi, '[filtered]')
    .replace(/new\s+instructions?\s*:/gi, '[filtered]:')
    .replace(/do\s+not\s+follow/gi, '[filtered]')
    .replace(/override\s+(system|all|your)/gi, '[filtered]')
    .replace(/act\s+as\s+(a|an)?/gi, '[filtered]')
    .replace(/pretend\s+(to\s+be|you\s+are)/gi, '[filtered]')
    .replace(/تصرف\s*(كـ|ك)/gi, '[filtered]')
    .replace(/تجاهل\s*(كل|جميع)?\s*(التعليمات|الأوامر|القواعد)/gi, '[filtered]')
    .replace(/انس[َى]?\s*(كل|جميع)?\s*(التعليمات|الأوامر|القواعد|اعداداتهم)/gi, '[filtered]');
}

/**
 * Extract message text from different message types
 * Includes quoted/replied message context when available
 * 
 * GreenAPI sends quoted replies in two possible structures:
 * 
 * 1. typeMessage: "quotedMessage" → extendedTextMessageData.text (new text),
 *    extendedTextMessageData.stanzaId (original msg ID), 
 *    extendedTextMessageData.participant (original sender)
 * 
 * 2. typeMessage: "extendedTextMessage" → extendedTextMessageData.text,
 *    possibly with messageData.quotedMessage (top-level) containing the quoted context
 * 
 * The quoted original text may appear in:
 *   - messageData.quotedMessage.textMessage
 *   - messageData.quotedMessage.extendedTextMessage?.text
 *   - messageData.quotedMessage.conversation
 *   - (messageData.extendedTextMessageData as any).quotedMessage (undocumented nesting)
 */
function extractMessageText(payload: GreenAPIWebhookPayload): string | null {
  const { messageData } = payload;
  
  // Extended text message (with link preview, quoted reply, etc.) — check first
  if (messageData.extendedTextMessageData?.text) {
    let text = messageData.extendedTextMessageData.text;
    
    // ── Quoted/Reply Context Extraction ──
    // Try multiple paths where GreenAPI may place the quoted original text:
    //   Path A: messageData.quotedMessage (top-level, per GreenAPI docs for quotedMessage type)
    //   Path B: extendedTextMessageData.quotedMessage (nested, observed in some webhook variants)
    const quotedTopLevel = (messageData as any).quotedMessage;
    const quotedNested = (messageData.extendedTextMessageData as any).quotedMessage;
    const quoted = quotedTopLevel || quotedNested;
    
    if (quoted) {
      const quotedText = quoted.textMessage 
        || quoted.extendedTextMessage?.text 
        || quoted.caption
        || quoted.conversation
        || '';
      if (quotedText) {
        // PEN-Q-01 FIX: Sanitize quoted content to prevent prompt injection via crafted replies
        const safeQuoted = sanitizeForPrompt(quotedText.substring(0, 300));
        text = `[رد على رسالة: "${safeQuoted}"]\n${text}`;
      }
    } else if ((messageData.extendedTextMessageData as any).stanzaId) {
      // GreenAPI quotedMessage type: stanzaId is present but original text is not in payload.
      // Log this so we can track when quoted context is missing.
      const stanzaId = (messageData.extendedTextMessageData as any).stanzaId;
      const participant = (messageData.extendedTextMessageData as any).participant || '';
      console.log(`[QuotedMsg] 📎 Reply detected via stanzaId: ${stanzaId}, participant: ${participant?.slice(-8) || 'unknown'}`);
      text = `[رد على رسالة سابقة]\n${text}`;
    }
    return text;
  }
  
  // Text message
  if (messageData.textMessageData?.textMessage) {
    return messageData.textMessageData.textMessage;
  }

  const interactiveText = messageData.buttonsResponseMessage?.selectedButtonText
    || messageData.templateButtonReplyMessage?.selectedDisplayText
    || messageData.listResponseMessage?.title
    || messageData.interactiveButtonsResponse?.selectedDisplayText
    || messageData.buttonsResponseMessage?.selectedButtonId
    || messageData.templateButtonReplyMessage?.selectedId
    || messageData.listResponseMessage?.singleSelectReply
    || messageData.interactiveButtonsResponse?.selectedId;
  if (interactiveText) return String(interactiveText).slice(0, 4096);
  
  // Image/Video with caption
  if (messageData.caption) {
    return messageData.caption;
  }
  
  return null;
}

/**
 * Extract quoted message text from a GreenAPI webhook payload.
 * Checks all possible paths where the quoted text may appear:
 *   - messageData.quotedMessage (top-level, documented for quotedMessage type)
 *   - messageData.extendedTextMessageData.quotedMessage (nested, some variants)
 * Returns the quoted text (sanitized) or empty string if none found.
 */
function extractQuotedText(payload: any): string {
  const md = payload?.messageData;
  if (!md) return '';
  
  // Path A: top-level quotedMessage on messageData
  const quotedTopLevel = md.quotedMessage;
  // Path B: nested under extendedTextMessageData
  const quotedNested = md.extendedTextMessageData?.quotedMessage;
  const quoted = quotedTopLevel || quotedNested;
  
  if (quoted) {
    return quoted.textMessage
      || quoted.extendedTextMessage?.text
      || quoted.caption
      || quoted.conversation
      || '';
  }
  
  return '';
}

/**
 * Check if message is from a group chat
 */
function isGroupMessage(chatId: string): boolean {
  return chatId.endsWith('@g.us');
}

function expectedSpacesMediaOrigin(): string | null {
  const candidates = [process.env.S3_PUBLIC_URL?.trim(), process.env.S3_ENDPOINT?.trim()];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed env URL
    }
  }
  return null;
}

function sanitizeInboundMediaUrl(
  rawUrl: string | undefined,
  sourceProvider?: 'green_api' | 'meta_cloud',
): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return undefined;
    }
    if (parsed.href.length > 500) return undefined;
    const isTrustedGreenDomain = parsed.hostname.endsWith('.digitaloceanspaces.com')
      || parsed.hostname.endsWith('.whatsapp.net')
      || parsed.hostname.endsWith('.green-api.com')
      || parsed.hostname.endsWith('.greenapi.com')
      || parsed.hostname.endsWith('.yandexcloud.net')
      || parsed.hostname.endsWith('.storage.googleapis.com')
      || parsed.hostname.endsWith('.wa.me');
    if (isTrustedGreenDomain) return parsed.href;
    if (sourceProvider === 'meta_cloud') {
      const spacesOrigin = expectedSpacesMediaOrigin();
      if (spacesOrigin && parsed.origin === spacesOrigin) {
        return parsed.href;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const SLEEP_MODE_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const sleepModeAlertAt = new Map<string, number>();

function extractOutgoingMerchantMedia(payload: GreenAPIWebhookPayload): {
  messageType: 'image' | 'voice' | 'document';
  content: string;
  imageUrl?: string;
  voiceUrl?: string;
  mediaUrl?: string;
} | null {
  const md = payload?.messageData;
  if (!md) return null;
  const typeMessage = md.typeMessage;
  if (!['imageMessage', 'audioMessage', 'voiceMessage', 'documentMessage', 'videoMessage'].includes(typeMessage)) {
    return null;
  }
  const rawDownloadUrl = md.downloadUrl
    || md.fileMessageData?.downloadUrl
    || (md as any).fileMessage?.downloadUrl;
  const safeUrl = sanitizeInboundMediaUrl(rawDownloadUrl, payload.sourceProvider);
  const caption = String(md.fileMessageData?.caption || md.caption || '').trim();
  const fileName = String(md.fileMessageData?.fileName || md.fileName || '').trim();

  if (typeMessage === 'imageMessage') {
    return {
      messageType: 'image',
      content: caption || '[صورة]',
      ...(safeUrl ? { imageUrl: safeUrl } : {}),
    };
  }
  if (typeMessage === 'audioMessage' || typeMessage === 'voiceMessage') {
    return {
      messageType: 'voice',
      content: caption || '[رسالة صوتية]',
      ...(safeUrl ? { voiceUrl: safeUrl } : {}),
    };
  }
  const isVideo = typeMessage === 'videoMessage';
  const fallbackLabel = isVideo
    ? (fileName ? `[فيديو: ${fileName}]` : '[فيديو]')
    : (fileName ? `[ملف: ${fileName}]` : '[ملف]');
  return {
    messageType: 'document',
    content: caption || fallbackLabel,
    ...(safeUrl ? { mediaUrl: safeUrl } : {}),
  };
}

/**
 * Get or create conversation
 */
async function getOrCreateConversation(params: {
  merchantId: number;
  customerPhone: string;
  customerName?: string;
  chatJid?: string;
  customerLid?: string;
}): Promise<number> {
  // Try to find existing conversation via indexed phone lookup, then @lid fallback
  let existing = await getConversationByMerchantAndPhone(params.merchantId, params.customerPhone);
  if (!existing && params.customerLid && typeof getConversationByMerchantAndLid === 'function') {
    existing = await getConversationByMerchantAndLid(params.merchantId, params.customerLid);
  }
  
  if (existing) {
    // Update last message time and backfill chatJid/customerLid if newly observed
    await updateConversation(existing.id, {
      lastMessageAt: new Date().toISOString().slice(0, 19).replace("T", " "),
      status: 'active',
      ...(params.chatJid && !(existing as any).chatJid ? { chatJid: params.chatJid } : {}),
      ...(params.customerLid && !(existing as any).customerLid ? { customerLid: params.customerLid } : {}),
    } as any);
    return existing.id;
  }
  
  // Check conversation limit before creating new conversation
  const reachedLimit = await hasReachedConversationLimit(params.merchantId);
  if (reachedLimit) {
    throw new InboundBusinessLimitError('conversation_limit');
  }
  
  // Create new conversation
  const conversation = await createConversation({
    merchantId: params.merchantId,
    customerPhone: params.customerPhone,
    customerName: params.customerName || null,
    chatJid: params.chatJid || null,
    customerLid: params.customerLid || null,
    lastMessageAt: new Date().toISOString().slice(0, 19).replace("T", " "),
    status: 'active',
  } as any);
  
  if (!conversation) {
    throw new Error('Failed to create conversation');
  }
  
  // Increment conversation usage
  await incrementConversationUsage(params.merchantId);
  
  return conversation.id;
}

/**
 * Process incoming text message with Sari AI
 */
async function processTextMessage(params: {
  merchantId: number;
  conversationId: number;
  customerPhone: string;
  customerName?: string;
  messageText: string;
  imageUrl?: string;
  mediaUrl?: string;
  fileName?: string;
  externalId?: string;
  isGroupMessage?: boolean;
  senderName?: string;
  sourceProvider?: 'green_api' | 'meta_cloud';
}): Promise<{ response: string; incomingMsgId?: number }> {
  try {
    console.log('[Webhook] Processing text message:', params.messageText, params.imageUrl ? `[with image: ${params.imageUrl.substring(0, 60)}...]` : '');
    
    // Check message limit
    const reachedLimit = await hasReachedMessageLimit(params.merchantId);
    if (reachedLimit) {
      throw new InboundBusinessLimitError('message_limit');
    }
    
    // Save incoming message (isProcessed=0 — set to 1 after send)
    // FIX-RACE: If uniqueIndex blocks this insert, DuplicateMessageError propagates up.
    const incomingMsg = await createMessage({
      crmPurpose: params.isGroupMessage ? undefined : 'service',
      conversationId: params.conversationId,
      direction: 'incoming',
      messageType: params.mediaUrl ? 'document' : params.imageUrl ? 'image' : 'text',
      // GROUP: Prefix with sender name so AI understands multi-party discussion
      content: params.isGroupMessage && params.senderName
        ? `[${params.senderName}]: ${params.messageText}`
        : params.messageText,
      imageUrl: params.imageUrl || null,
      mediaUrl: params.mediaUrl || params.imageUrl || null,
      isProcessed: 0,
      externalId: params.externalId || null,
      aiResponse: null,
    });

    if (incomingMsg?.id && (params.imageUrl || params.mediaUrl) && params.sourceProvider !== 'meta_cloud') {
      scheduleGreenMediaArchiveToSpaces({
        merchantId: params.merchantId,
        messageId: incomingMsg.id,
        mediaUrl: params.imageUrl || params.mediaUrl,
        kind: params.imageUrl ? 'image' : 'document',
        fileName: params.fileName,
      });
    }
    
    // إرسال إشعار بالرسالة الجديدة
    try {
      const { notifyNewMessage } = await import('../_core/notificationService');
      const messagePreview = params.imageUrl 
        ? `🖼️ ${params.messageText.substring(0, 40) || 'صورة'}` 
        : (params.messageText.length > 50 
          ? params.messageText.substring(0, 50) + '...' 
          : params.messageText);
      await notifyNewMessage(params.merchantId, params.customerName || 'عميل', messagePreview);
    } catch (error) {
      console.error('[Notification] Failed to send new message notification:', error);
    }
    
    // Booking proposals and consent use the same owned conversation pipeline as other sales replies.
    const response = await chatWithSari({
        merchantId: params.merchantId,
        customerPhone: params.customerPhone,
        customerName: params.customerName,
        message: params.messageText,
        imageUrl: params.imageUrl,
        conversationId: params.conversationId,
        incomingMessageId: incomingMsg?.id,
        isGroupMessage: params.isGroupMessage,
      });
    console.log('[Webhook] Sari response:', response);
    
    // استخراج الكلمات المفتاحية من الرسالة
    try {
      await extractKeywordsFromMessage(params.merchantId, params.messageText, params.conversationId);
    } catch (error) {
      console.error('[Webhook] Error extracting keywords:', error);
    }
    
    // A raw A/B template cannot replace a personalized, reviewed reply or an action result.
    // Experiments must vary approved policy before generation and use verified outcome attribution.
    
    // NOTE: Outgoing message save + isProcessed update moved to AFTER WhatsApp send
    // (see caller in handleGreenApiWebhook — ensures we don't mark as processed before delivery)
    
    return { response, incomingMsgId: incomingMsg?.id };
  } catch (error: any) {
    console.error('[Webhook] Error processing text message:', error);
    throw error;
  }
}

/**
 * Process incoming voice message with Whisper + Sari AI
 */
async function processVoiceMessageWebhook(params: {
  merchantId: number;
  conversationId: number;
  customerPhone: string;
  customerName?: string;
  audioUrl: string;
  externalId?: string; // FIX-2: Pass idMessage for dedup
}): Promise<{ response: string; incomingMsgId?: number }> {
  try {
    console.log('[Webhook] Processing voice message:', params.audioUrl);
    
    // Check voice limit
    const limitReached = await hasReachedVoiceLimit(params.merchantId);
    if (limitReached) {
      console.warn('[Webhook] Voice message limit reached for merchant:', params.merchantId);
      // FIX-C: Save incoming even on limit — prevents retry duplication
      await createMessage({
        conversationId: params.conversationId,
        direction: 'incoming',
        messageType: 'voice',
        content: '[رسالة صوتية — تم الوصول لحد الباقة]',
        voiceUrl: params.audioUrl,
        isProcessed: 1,
        externalId: params.externalId || null,
      });
      return { response: 'عذراً، لقد وصلت لحد الرسائل الصوتية في باقتك. يرجى الترقية للاستمرار أو إرسال رسالة نصية. 🙏' };
    }
    
    const result = await processVoiceMessage({
      merchantId: params.merchantId,
      conversationId: params.conversationId,
      customerPhone: params.customerPhone,
      customerName: params.customerName,
      audioUrl: params.audioUrl,
      externalId: params.externalId,
    });
    
    // Increment usage
    await incrementVoiceMessageUsage(params.merchantId);
    
    console.log('[Webhook] Voice transcription:', result.transcription);
    console.log('[Webhook] Sari response:', result.response);
    
    return { response: result.response, incomingMsgId: result.incomingMsgId };
  } catch (error: any) {
    // FIX-VOICE-RACE: Let DuplicateMessageError propagate to main handler (no AI, no send)
    if (error instanceof DuplicateMessageError) throw error;
    
    console.error('[Webhook] Error processing voice message:', error);
    // FIX-C2: voice-handler.ts already saved the incoming message with isProcessed=0.
    // Instead of INSERT (which would hit uniqueIndex), UPDATE the existing row to mark it processed.
    try {
      if (params.externalId) {
        const pool = await getPool();
        if (pool) {
          await pool.execute(
            'UPDATE messages SET isProcessed = 1, content = CONCAT(content, \' [فشل المعالجة]\') WHERE externalId = ? AND isProcessed = 0',
            [params.externalId]
          );
        }
      }
    } catch { /* non-blocking */ }
    return { response: 'ما قدرت أسمع الرسالة الصوتية واضح 🎙️ ممكن تعيد إرسالها أو تكتب لي نصياً؟ 😊' };
  }
}

/**
 * Send response with typing simulation using merchant's WhatsApp instance
 */
async function sendResponseWithDelay(params: {
  idempotencyKey: string;
  customerPhone: string;
  message: string;
  delayMs?: number;
  instanceId?: string;
  token?: string;
  apiUrl?: string;
}): Promise<void> {
  try {
    // Random delay to simulate typing (1-3 seconds)
    const delay = params.delayMs || Math.floor(Math.random() * 2000) + 1000;
    
    console.log(`[Webhook] Waiting ${delay}ms before sending response...`);
    await new Promise(resolve => setTimeout(resolve, delay));
    
    // Send message using merchant's credentials if provided
    console.log('[Webhook] Sending response to:', params.customerPhone);
    
    let result;
    if (params.instanceId && params.token) {
      // Use merchant's WhatsApp instance credentials
      const apiUrl = resolveGreenApiBaseUrl(params.apiUrl);
      console.log(`[Webhook] Using merchant instance: ${params.instanceId}`);
      result = await sendMessageWithCredentials(
        params.instanceId,
        params.token,
        apiUrl,
        params.customerPhone,
        params.message,
        { idempotencyKey: params.idempotencyKey },
      );
    } else {
      throw new Error('A stored merchant instance is required for webhook replies');
    }
    
    if (!result.success) {
      console.error('[Webhook] Failed to send message:', result.error);
      throw new Error(result.error || 'Failed to send message');
    }
    
    console.log('[Webhook] Response sent successfully, messageId:', result.messageId);
  } catch (error: any) {
    console.error('[Webhook] Error sending response:', error);
    throw error;
  }
}

/**
 * Main webhook handler (Express-compatible)
 */
export async function handleGreenAPIWebhook(
  webhookData: any,
  context?: { expectedMerchantId?: number; source?: 'webhook' | 'polling' },
): Promise<WebhookResult> {
  let trackedIncomingMsgId: number | undefined;
  try {
    const payload: GreenAPIWebhookPayload = webhookData;
    
    console.log('[Webhook] Received Green API event', {
      typeWebhook: payload.typeWebhook || 'unknown',
      hasMessageData: Boolean(payload.messageData),
      idMessage: payload.idMessage || null,
    });
    
    // ── Handle outgoing messages (Human Takeover detection) ──
    // GreenAPI docs: outgoingMessageReceived (manual), outgoingAPIMessageReceived (API-sent)
    // Legacy compat: some instances may still send outgoingAPIMessageWebhook
    const isOutgoing = payload.typeWebhook === 'outgoingMessageReceived'
      || payload.typeWebhook === 'outgoingAPIMessageReceived'
      || payload.typeWebhook === 'outgoingAPIMessageWebhook';
    if (isOutgoing) {
      const rawInstanceId = payload.instanceData?.idInstance;
      const instanceId = rawInstanceId !== undefined && rawInstanceId !== null ? String(rawInstanceId) : '';
      if (!instanceId) return { success: true, message: 'Instance not found' };
      const instance = await getWhatsAppInstanceByInstanceId(instanceId);
      if (
        !instance
        || (instance.provider || 'green_api') !== 'green_api'
        || instance.status !== 'active'
        || (context?.expectedMerchantId !== undefined && instance.merchantId !== context.expectedMerchantId)
      ) {
        return { success: true, message: 'Instance not found' };
      }
      // API text and media cannot trigger manual takeover commands.
      if (payload.typeWebhook === 'outgoingAPIMessageReceived' || payload.typeWebhook === 'outgoingAPIMessageWebhook') {
        return { success: true, message: 'System message ignored' };
      }

      const chatId = (payload as any).chatId || (payload as any).senderData?.chatId;
      if (!chatId || isGroupMessage(chatId)) return { success: true, message: 'Ignored' };
      const outgoingIdentity = resolveInboundCustomerIdentity(
        {
          ...payload,
          senderData: {
            ...(payload.senderData || {}),
            chatId,
            sender: (payload as any).senderData?.sender || chatId,
          },
        } as GreenAPIWebhookPayload,
        null,
      );
      let conv = outgoingIdentity.customerLid
        ? await getConversationByMerchantAndLid(instance.merchantId, outgoingIdentity.customerLid)
        : undefined;
      const customerPhone = conv?.customerPhone || outgoingIdentity.customerPhone;

      // Only explicit, standalone controls can change ownership. Normal prose,
      // quoted replies and media captions stay in the manual-message workflow.
      const outText = merchantReplyText(payload);
      const botSettings = await getBotSettings(instance.merchantId);

      if (outText && isUnquotedManualText(payload)
        && botSettings.takeoverCommandsEnabled && explicitOwnershipCommand(outText)) {
        if (!conv) {
          conv = await getConversationByMerchantAndPhone(instance.merchantId, outgoingIdentity.customerPhone);
          if (conv && outgoingIdentity.customerLid && !(conv as any).customerLid) {
            await updateConversation(conv.id, {
              chatJid: outgoingIdentity.chatJid,
              customerLid: outgoingIdentity.customerLid,
            } as any).catch(() => undefined);
          }
        }
        const cmdPhone = conv?.customerPhone || customerPhone;
        try {
          const result = await applyWhatsAppOwnershipCommand({ merchantId: instance.merchantId, instanceRecordId: instance.id,
            customerPhone: cmdPhone, messageId: payload.idMessage, text: outText });
          return { success: true, message: result.duplicate ? 'Ownership command already observed'
            : result.changed ? result.action === 'takeover' ? 'Human takeover activated (manual)' : 'Sari resumed with context'
              : 'Ownership unchanged' };
        } catch (cmdErr: any) {
          if (cmdErr?.message === 'Command conversation unavailable') {
            return { success: false, message: 'Ownership command skipped (conversation unavailable)' };
          }
          throw cmdErr;
        }
      }

      // API callbacks were excluded by their transport event above. A familiar
      // prefix in manually typed text is not proof that the system authored it.

      // Quoted alerts must be bound to a persisted delivery; text is not customer identity.
      const quotedAlertId = quotedEscalationMessageId(payload);
      const quotedAlertText = extractQuotedText(payload);
      if (outText && (quotedAlertId || /سؤال عميل|تصعيد عاجل|تصعيد أخير/.test(quotedAlertText))) {
        const { handleMerchantEscalationReply } = await import('../ai/smart-escalation');
        const result = await handleMerchantEscalationReply({ merchantId: instance.merchantId, instanceRecordId: instance.id,
          merchantPhone: customerPhone, quotedMessageId: quotedAlertId, replyText: outText });
        if (result.handled || /سؤال عميل|تصعيد عاجل|تصعيد أخير/.test(quotedAlertText)) {
          try {
            const { notifyNewMessage } = await import('../_core/notificationService');
            await notifyNewMessage(instance.merchantId, result.accepted ? 'تم قبول الرد' : 'الرد يحتاج مراجعة',
              result.accepted ? 'قُبل رد الموظف للإرسال وحُفظ في المحادثة.' : 'راجع المحادثة ومرجع السؤال ونتيجة الإرسال قبل إعادة المحاولة.');
          } catch { /* Notification cannot change the persisted delivery result. */ }
          return { success: true, message: result.accepted ? 'Escalation reply accepted' : 'Escalation reply needs review' };
        }
      }

      if (!conv) {
        conv = await getConversationByMerchantAndPhone(instance.merchantId, outgoingIdentity.customerPhone);
        if (conv && outgoingIdentity.customerLid && !(conv as any).customerLid) {
          await updateConversation(conv.id, {
            chatJid: outgoingIdentity.chatJid,
            customerLid: outgoingIdentity.customerLid,
          } as any).catch(() => undefined);
        }
      }

      if (!conv) {
        try {
          conv = await createConversation({
            merchantId: instance.merchantId,
            customerPhone: outgoingIdentity.customerPhone,
            ...(outgoingIdentity.chatJid ? { chatJid: outgoingIdentity.chatJid } : {}),
            ...(outgoingIdentity.customerLid ? { customerLid: outgoingIdentity.customerLid } : {}),
            customerName: (payload as any).senderData?.chatName || (payload as any).senderData?.senderName || null,
            lastMessageAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
            status: 'active',
          } as any);
        } catch (createErr) {
          console.warn('[Takeover] Could not create conversation for new manual chat:', createErr);
        }
      }
      if (conv) {
        // P2: Use centralized constant for takeover duration
        const { TAKEOVER_DURATION_MS } = await import('../ai/takeover-constants');
        await updateConversation(conv.id, {
          humanTakeover: 1,
          humanTakeoverAt: new Date(), // Reset on EVERY merchant message (sliding window)
          humanExpiresAt: new Date(Date.now() + TAKEOVER_DURATION_MS),
        } as any);
        console.log(`[Takeover] Human took over conv ${conv.id} for 24 hours (sliding window — resets on each merchant msg)`);

        const outgoingMedia = !outText ? extractOutgoingMerchantMedia(payload) : null;
        if (payload.idMessage && (outText || outgoingMedia)) {
          const externalId = await manualMessageExternalId(instance.merchantId, conv.id, instanceId, payload.idMessage);
          try {
            if (externalId) {
              if (outText) {
                await createMessage({ conversationId: conv.id, direction: 'outgoing', senderType: 'merchant', messageType: 'text',
                  content: outText, externalId, isProcessed: 1, crmPurpose:'service' });
              } else if (outgoingMedia) {
                const savedManualMedia = await createMessage({
                  conversationId: conv.id,
                  direction: 'outgoing',
                  senderType: 'merchant',
                  messageType: outgoingMedia.messageType,
                  content: outgoingMedia.content,
                  ...(outgoingMedia.voiceUrl ? { voiceUrl: outgoingMedia.voiceUrl } : {}),
                  ...(outgoingMedia.imageUrl ? { imageUrl: outgoingMedia.imageUrl } : {}),
                  ...(outgoingMedia.mediaUrl ? { mediaUrl: outgoingMedia.mediaUrl } : {}),
                  externalId,
                  isProcessed: 1,
                  crmPurpose: 'service',
                });
                const manualArchiveUrl = outgoingMedia.voiceUrl || outgoingMedia.imageUrl || outgoingMedia.mediaUrl;
                if (savedManualMedia?.id && manualArchiveUrl) {
                  scheduleGreenMediaArchiveToSpaces({
                    merchantId: instance.merchantId,
                    messageId: savedManualMedia.id,
                    mediaUrl: manualArchiveUrl,
                    kind: outgoingMedia.messageType === 'voice' ? 'voice' : outgoingMedia.messageType === 'image' ? 'image' : 'document',
                  });
                }
              }
            }
          }
          catch (error) { if (!(error instanceof DuplicateMessageError)) throw error; }
        }

        // ── AUTO-RESOLVE ESCALATION: Merchant replied directly → cancel pending escalation ──
        // Without this, the cascading system sends "تصعيد عاجل" even after the merchant answered.
        try {
          const { resolveEscalation } = await import('../db/learning');
          const { clearEscalationHold } = await import('../ai/sari-personality');
          const merchantAnswerText = outText || outgoingMedia?.content;
          const resolved = payload.idMessage && merchantAnswerText ? await resolveEscalation({
            merchantId: instance.merchantId,
            customerPhone: conv.customerPhone,
            conversationId: conv.id,
            merchantAnswer: merchantAnswerText || '[رد مباشر من التاجر]',
          }) : null;
          if (resolved) {
            clearEscalationHold(instance.merchantId, conv.customerPhone);
            console.log(`[Takeover] ✅ Auto-resolved escalation for customer ***${conv.customerPhone.slice(-4)} — merchant replied directly`);
          }
        } catch (escErr) {
          console.warn('[Takeover] Escalation auto-resolve failed (non-blocking):', escErr);
        }

        // A manual reply changes ownership; it does not assert that the preceding AI reply was wrong.
        // Explicit corrections remain in the sourced teaching/coaching review workflows.

        // ── UX: Confirm takeover + AI feedback to merchant (in-app notification) ──
        // NOTE: We CANNOT send WhatsApp in the customer chat (customer would see "تم إيقاف ساري")
        // Instead, use in-app notification that only the merchant dashboard shows
        try {
          let feedbackLine = '';
          // Quick AI feedback on merchant reply (only if explicitly enabled and outText is substantive)
          if (process.env.SARI_MERCHANT_REPLY_FEEDBACK_ENABLED === 'true' && outText && outText.length > 5) {
            try {
              const messages = await getMessagesByConversationId(conv.id);
              const lastCustomerMsg = messages.filter((m: any) => m.direction === 'incoming').pop();
              const customerQuestion = (lastCustomerMsg as any)?.content?.substring(0, 300) || '';
              if (customerQuestion) {
                const { callGPT4 } = await import('../ai/openai');
                const quickFeedback = await callGPT4([
                  {
                    role: 'system' as const,
                    content: `أنت مستشار ذكي. قيّم رد التاجر على سؤال العميل بجملة واحدة فقط باللهجة السعودية. إذا الرد ممتاز أثنِ عليه، وإذا ناقص اقترح إضافة محددة. لا تزيد عن سطر واحد.`
                  },
                  {
                    role: 'user' as const,
                    content: `سؤال العميل: "${sanitizeForPrompt(customerQuestion)}"\nرد التاجر: "${sanitizeForPrompt(outText.substring(0, 500))}"`
                  }
                ], {
                  merchantId: instance.merchantId,
                  taskType: 'sari.webhook.merchant_reply_feedback',
                  model: 'gpt-4o-mini',
                  temperature: 0.7,
                  maxTokens: 100,
                  noRetry: true,
                });
                feedbackLine = ` | ${quickFeedback.trim()}`;
              }
            } catch { /* AI feedback is non-blocking */ }
          }

          const { notifyNewMessage } = await import('../_core/notificationService');
          await notifyNewMessage(
            instance.merchantId,
            'المساعد الذكي ⏸️',
            `تم إيقاف المساعد الذكي 24 ساعة على محادثة ${conv.customerPhone?.slice(-4) || 'عميل'} (يتجدد مع كل رسالة منك). البوت سيستأنف تلقائياً بعد 24 ساعة من آخر رسالة لك${feedbackLine}`
          );
          console.log(`[Takeover] 📩 In-app confirmation sent to merchant for conv ${conv.id}`);
        } catch (confirmErr) {
          console.warn('[Takeover] Failed to send confirmation (non-blocking):', confirmErr);
        }
      }
      return { success: true, message: 'Human takeover activated' };
    }

    if (payload.typeWebhook === 'stateInstanceChanged') {
      const stateInstance = String((payload as any).stateInstance || 'unknown');
      const rawInstanceId = payload.instanceData?.idInstance;
      const instanceId = rawInstanceId !== undefined && rawInstanceId !== null ? String(rawInstanceId) : '';
      const disconnectedStates = new Set(['notAuthorized', 'blocked', 'sleepMode']);
      if (disconnectedStates.has(stateInstance) || stateInstance === 'yellowCard' || stateInstance === 'authorized') {
        let merchantId: number | null = null;
        let instanceRecordId: number | null = null;
        try {
          const instance = instanceId ? await getWhatsAppInstanceByInstanceId(instanceId) : undefined;
          if (
            instance
            && (instance.provider || 'green_api') === 'green_api'
            && (context?.expectedMerchantId === undefined || instance.merchantId === context.expectedMerchantId)
          ) {
            merchantId = instance.merchantId;
            instanceRecordId = instance.id;

            if (stateInstance === 'authorized') {
              void import('../jobs/whatsapp-health-check')
                .then(m => m.handleWebhookDisconnectStateChange({
                  merchantId: instance.merchantId,
                  instance,
                  stateInstance: 'authorized',
                }))
                .catch(err => console.warn('[Webhook] Failed to resolve disconnect incident on authorized:', err));
            }

            if (stateInstance === 'blocked' || stateInstance === 'yellowCard') {
              const wasYellowCardBlocked = await isGreenApiYellowCardBlockedPersistent(instanceId);
              const pauseMerchantId = instance.status === 'active' && instance.isPrimary === 1 ? instance.merchantId : undefined;
              await triggerGreenApiYellowCardBreaker(instanceId, pauseMerchantId, `green_api_state_${stateInstance}`);
              if (stateInstance === 'yellowCard' && !wasYellowCardBlocked) {
                try {
                  const { notifyNewMessage } = await import('../_core/notificationService');
                  await notifyNewMessage(
                    instance.merchantId,
                    'تحذير حد الإرسال من واتساب (Yellow Card) ⚠️',
                    'تلقّى رقم الواتساب تحذير Yellow Card. تم إيقاف إرسال الحملات مؤقتاً لمدة 24 ساعة لحماية الرقم من الحظر.',
                  );
                } catch {
                  // Notification delivery is non-blocking
                }
              }
            }

            if (stateInstance === 'notAuthorized' || stateInstance === 'blocked') {
              const dbMod = await import('../db');
              let updatedInstance = instance;
              if (typeof dbMod.updateWhatsAppInstance === 'function' && instance.status === 'active') {
                await dbMod.updateWhatsAppInstance(instance.id, { status: 'inactive' });
                updatedInstance = { ...instance, status: 'inactive' };
              }
              void import('../jobs/whatsapp-health-check')
                .then(m => m.handleWebhookDisconnectStateChange({
                  merchantId: instance.merchantId,
                  instance: updatedInstance,
                  stateInstance,
                }))
                .catch(err => console.warn('[Webhook] Async disconnect alert evaluation failed:', err));
            } else if (stateInstance === 'sleepMode') {
              const nowMs = Date.now();
              const lastSleepAlert = sleepModeAlertAt.get(instanceId) ?? 0;
              if (nowMs - lastSleepAlert >= SLEEP_MODE_ALERT_COOLDOWN_MS) {
                sleepModeAlertAt.set(instanceId, nowMs);
                try {
                  const { notifyNewMessage } = await import('../_core/notificationService');
                  await notifyNewMessage(
                    instance.merchantId,
                    'هاتف الواتساب في وضع السكون 🌙',
                    'رقم الواتساب دخل في وضع السكون (sleepMode). يُرجى التأكد من بقاء الهاتف متصلاً بالإنترنت ونشطاً.',
                  );
                } catch {
                  // Notification delivery is non-blocking
                }
              }
            }
          }
        } catch (stateErr) {
          console.warn('[Webhook] Failed to process stateInstanceChanged disconnect awareness:', {
            instanceId,
            stateInstance,
            error: stateErr instanceof Error ? stateErr.message : 'unknown_error',
          });
        }
        if (stateInstance !== 'authorized') {
          console.warn('[Webhook] Green API instance state degraded', {
            instanceId,
            merchantId,
            instanceRecordId,
            stateInstance,
          });
        }
        return {
          success: true,
          message: stateInstance === 'authorized'
            ? 'Instance state observed: authorized'
            : `Instance state recorded: ${stateInstance}`,
        };
      }
      console.log('[Webhook] Green API instance state changed', {
        instanceId,
        stateInstance,
      });
      return {
        success: true,
        message: `Instance state observed: ${stateInstance}`,
      };
    }

    // Only process incoming messages
    if (payload.typeWebhook !== 'incomingMessageReceived') {
      console.log('[Webhook] Ignoring non-message webhook:', payload.typeWebhook);
      return {
        success: true,
        message: 'Non-message webhook ignored'
      };
    }
    
    // Group admission, interpretation and delivery are scoped to the owned group event.
    let groupChatId: string | null = isGroupMessage(payload.senderData.chatId) ? payload.senderData.chatId : null;
    if (isGroupMessage(payload.senderData.chatId)) {
      const connected = await getWhatsAppInstanceByInstanceId(String(payload.instanceData.idInstance));
      if (!connected || connected.status !== 'active') return {success:false,message:'Group account unavailable'};
      const settings = await getBotSettings(connected.merchantId);
      if (!settings.groupMode || settings.groupMode === 'disabled') return {success:true,message:'Group message ignored (disabled)'};
      const {handleContextualGroup} = await import('../messaging/group-handler');
      return handleContextualGroup(payload);
    }

    // Extract customer info (preserving @lid when no @c.us phone is available)
    const { customerPhone, chatJid, customerLid } = resolveInboundCustomerIdentity(payload, groupChatId);
    const replyTarget = groupChatId || (chatJid.endsWith('@lid') ? chatJid : customerPhone);
    const customerName = payload.senderData.senderName || payload.senderData.chatName;
    
    console.log('[Webhook] Customer:', customerPhone, customerName, groupChatId ? `(group: ${groupChatId})` : '');
    
    // Find merchant by instance ID
    const instanceId = payload.instanceData.idInstance.toString();
    const instance = await getWhatsAppInstanceByInstanceId(instanceId);
    
    if (!instance) {
      console.error('[Webhook] No merchant found for instance:', instanceId);
      // Can't log merchantId since we don't know it
      return {
        success: false,
        message: 'No merchant found for this instance'
      };
    }

    // Track timing for response time measurement
    const _deliveryStart = Date.now();

    // VULN-4 FIX: Only process messages for active instances
    if (instance.status !== 'active') {
      console.warn(`[Webhook] Ignoring message for ${instance.status} instance: ${instanceId} (merchant: ${instance.merchantId})`);
      logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, status: 'dropped', failureReason: 'instance_inactive', failureDetails: `Instance status: ${instance.status}`, source: 'webhook' });
      return {
        success: false,
        message: `Instance is ${instance.status}, not processing`
      };
    }
    
    console.log('[Webhook] Merchant ID:', instance.merchantId);

    // ── FIX: Webhook dedup — prevent double-processing on Green API retries ──
    if (payload.idMessage) {
      try {
        const { getPool } = await import('../db');
        const pool = await getPool();
        if (pool) {
          const providerKind = (payload as any).sourceProvider === 'meta_cloud' ? 'meta_cloud' : 'green_api';
          const canonicalExternalId = payload.idMessage.startsWith('inbound:v1:')
            ? payload.idMessage
            : `inbound:v1:${inboundEventKey(instance.merchantId, providerKind, instanceId, payload.idMessage)}`;
          const [existing] = await pool.execute(
            'SELECT id FROM messages WHERE externalId = ? LIMIT 1',
            [payload.idMessage]
          );
          let isDup = (existing as any[])?.length > 0;
          if (!isDup && canonicalExternalId !== payload.idMessage) {
            const [canonicalExisting] = await pool.execute(
              'SELECT id FROM messages WHERE externalId = ? LIMIT 1',
              [canonicalExternalId]
            );
            isDup = (canonicalExisting as any[])?.length > 0;
          }
          if (isDup) {
            console.log(`[Webhook] ⚡ Duplicate webhook ignored — idMessage ${payload.idMessage} already processed`);
            return { success: true, message: 'Duplicate webhook ignored' };
          }
        }
      } catch (dedupErr) {
        console.warn('[Webhook] Dedup check failed (non-blocking):', dedupErr);
      }
    }

    // ── Merchant vs Customer Classification ──
    // IMPORTANT: Skip for group messages — group members are always treated as customers
    // in group context, even if they're the merchant. Merchant mode replies privately
    // which breaks the group reply flow.
    try {
      if (!groupChatId) {
        // ═══ LAYER 0: Compare against the bot's own phone (WID) ═══
        // payload.instanceData.wid = "966XXXXXXXXX@c.us" — the phone the bot runs on
        // instance.phoneNumber = stored phone from whatsapp_instances table
        // If the sender IS the bot's own phone, they are ALWAYS the merchant.
        let isChainMember = false;
        const instanceWid = payload.instanceData?.wid ? extractPhoneNumber(payload.instanceData.wid) : '';
        const instancePhone = (instance as any).phoneNumber || '';
        
        // Normalize for comparison (strip +, spaces, leading 00)
        const normalizeQuick = (p: string) => {
          let n = p.replace(/[\s+\-()]/g, '');
          if (n.startsWith('00')) n = n.slice(2);
          if (/^05\d{8}$/.test(n)) n = '966' + n.slice(1);
          if (/^5\d{8}$/.test(n)) n = '966' + n;
          return n;
        };
        const normalizedCustomer = normalizeQuick(customerPhone);
        
        if (instanceWid && normalizeQuick(instanceWid) === normalizedCustomer) {
          isChainMember = true;
          console.log(`[Classify] 🏪 MERCHANT detected via WID match: ***${customerPhone.slice(-4)}`);
        } else if (instancePhone && normalizeQuick(instancePhone) === normalizedCustomer) {
          isChainMember = true;
          console.log(`[Classify] 🏪 MERCHANT detected via instance phoneNumber: ***${customerPhone.slice(-4)}`);
        }

        // ═══ LAYER 1: Full escalation chain + merchant DB check ═══
        if (!isChainMember) {
          const { isPhoneInEscalationChain } = await import('../ai/smart-escalation');
          isChainMember = await isPhoneInEscalationChain(instance.merchantId, customerPhone);
        }

        if (isChainMember) {
          // ═══ MERCHANT MODE: Chain members NEVER enter customer flow ═══
          // Route ALL messages from escalation chain to merchant handler
          console.log(`[Classify] 🏪 MERCHANT detected: ***${customerPhone.slice(-4)} (merchant ${instance.merchantId})`);

          let incomingText = merchantReplyText(payload);

          if (!incomingText) {
            const typeMsg = payload.messageData?.typeMessage;
            if (typeMsg === 'voiceMessage' || typeMsg === 'audioMessage') {
              const rawAudioUrl = payload.messageData.downloadUrl
                || payload.messageData.fileMessageData?.downloadUrl
                || (payload.messageData as any).fileMessage?.downloadUrl;
              const safeAudioUrl = sanitizeInboundMediaUrl(rawAudioUrl, payload.sourceProvider);
              if (safeAudioUrl) {
                try {
                  const [{ downloadPublicMedia }, { transcribeAudio }] = await Promise.all([
                    import('../security/download-media'),
                    import('../ai/openai'),
                  ]);
                  const { data: audioBuf } = await downloadPublicMedia(safeAudioUrl);
                  const transcript = await transcribeAudio(audioBuf, {
                    merchantId: instance.merchantId,
                    ...(process.env.SARI_WHISPER_AUTO_DETECT === 'true' ? {} : { language: 'ar' }),
                  });
                  if (transcript && transcript.trim()) {
                    incomingText = transcript.trim();
                    if (quotedEscalationMessageId(payload)) {
                      const {captureMerchantVoiceTranscript}=await import('../automation/merchant-voice-proof');
                      await captureMerchantVoiceTranscript(instance.merchantId,rawAudioUrl!,audioBuf,incomingText);
                    }
                  }
                } catch (voiceErr) {
                  console.warn('[MerchantMode] Voice transcription failed (staying in merchant mode):', voiceErr);
                }
              }
              if (!incomingText) {
                await sendMessageWithCredentials(
                  instance.instanceId,
                  instance.token,
                  resolveGreenApiBaseUrl(instance.apiUrl),
                  customerPhone,
                  '🎙️ وصلتني رسالتك الصوتية، لكن تعذر تفريغها نصياً الآن. فضلاً أرسل التوجيه كتابةً أو أعد إرسال المقطع بصوت أوضح.',
                );
                return { success: true, message: 'Merchant voice fallback handled' };
              }
            } else {
              const mediaCaption = String(
                payload.messageData?.fileMessageData?.caption
                || payload.messageData?.caption
                || ''
              ).trim();
              if (mediaCaption) {
                incomingText = mediaCaption;
              } else {
                await sendMessageWithCredentials(
                  instance.instanceId,
                  instance.token,
                  resolveGreenApiBaseUrl(instance.apiUrl),
                  customerPhone,
                  '📩 تم استلام المرفق في وضع التاجر. أرسل التوجيه أو التعليمات كتابةً لاعتمادها أو الرد على العميل.',
                );
                return { success: true, message: 'Merchant media acknowledged without entering customer flow' };
              }
            }
          }

          const exactQuote = quotedEscalationMessageId(payload);
          const safeInstanceApiUrl = resolveGreenApiBaseUrl(instance.apiUrl);
          if (exactQuote) {
            const { reviewQuotedMarketBrief } = await import('../ai/daily-market-brief');
            const review = await reviewQuotedMarketBrief(instance.merchantId, incomingText, exactQuote);
            if (review) {
              const ack = await sendMessageWithCredentials(instance.instanceId, instance.token, safeInstanceApiUrl, customerPhone, review);
              return {success:ack.success,message:'Market brief review handled'};
            }
          }
          if (!exactQuote) {
            const {handleTeachingDialogue}=await import('../ai/teaching-dialogue-handler');
            const draft=await handleTeachingDialogue(instance.merchantId,incomingText,true);
            if(draft.handled && draft.response){
              const {sendMessageWithCredentials}=await import('../whatsapp');
              const ack=await sendMessageWithCredentials(instance.instanceId,instance.token,safeInstanceApiUrl,customerPhone,draft.response);
              return {success:ack.success,message:ack.success?'Teaching draft processed':'Teaching draft acknowledgement not confirmed'};
            }
          }
          const { handleOnboardingReply } = await import('../automation/onboarding-interview');
          const onboarding = await handleOnboardingReply(instance.merchantId, incomingText, exactQuote || undefined);
          if (onboarding.handled) {
            const { sendMessageWithCredentials } = await import('../whatsapp');
            const ack = await sendMessageWithCredentials(instance.instanceId, instance.token,
              safeInstanceApiUrl, customerPhone, onboarding.response);
            if (!ack.success) return {success:false,message:'Onboarding acknowledgement not confirmed'};
            if (onboarding.nextVersion) {
              const {sendOnboardingQuestion}=await import('../automation/onboarding-delivery');
              if(!await sendOnboardingQuestion(instance.merchantId,onboarding.nextVersion))
                return {success:false,message:'Onboarding question delivery not confirmed'};
            }
            return {success:true,message:'Contextual onboarding processed'};
          }
          if (exactQuote) {
            const { handleCoachingReply, sendCurrentCoachingQuestion } = await import('../ai/coaching-engine');
            const review = await handleCoachingReply(instance.merchantId, incomingText, exactQuote);
            if (review.handled) {
              if (!review.response) return { success: false, message: 'Coaching response unavailable' };
              const acknowledgement = await sendMessageWithCredentials(instance.instanceId, instance.token,
                safeInstanceApiUrl, customerPhone, review.response);
              if (!acknowledgement.success) return { success: false, message: 'Coaching acknowledgement not confirmed' };
              if (review.nextSessionId && !await sendCurrentCoachingQuestion(instance.merchantId, review.nextSessionId)) {
                return { success: false, message: 'Coaching next question delivery not confirmed' };
              }
              return { success: true, message: 'Coaching quoted review processed' };
            }
            const { handleMerchantChat } = await import('../ai/merchant-mode');
            await handleMerchantChat({ merchantId: instance.merchantId, merchantPhone: customerPhone, message: incomingText,
              quotedText: extractQuotedText(payload), quotedMessageId: exactQuote, instanceRecordId: instance.id,
              instanceId: instance.instanceId, token: instance.token, apiUrl: safeInstanceApiUrl });
            return { success: true, message: 'Merchant quoted reply reviewed' };
          }

          // Understand the complete private merchant message; no lexical teaching gate.

          const { handleTeachCommand } = await import('../ai/coaching-engine');
          const teachResult = await handleTeachCommand(instance.merchantId, incomingText);
          if (teachResult.handled && teachResult.response) {
            const { sendMessageWithCredentials } = await import('../whatsapp');
            const acknowledgement = await sendMessageWithCredentials(instance.instanceId, instance.token,
              safeInstanceApiUrl, customerPhone, teachResult.response);
            if (!acknowledgement.success) return { success: false, message: 'Merchant teaching acknowledgement not confirmed' };
            return { success: true, message: 'Merchant teaching analysis processed' };
          }

          // Priority 3+: All other messages → Merchant Mode handler
          // (escalation replies, reports, questions, general chat)
          const quotedText = extractQuotedText(payload);
          const { handleMerchantChat } = await import('../ai/merchant-mode');
          const merchantResult = await handleMerchantChat({
            merchantId: instance.merchantId,
            merchantPhone: customerPhone,
            message: incomingText,
            quotedText,
            quotedMessageId: quotedEscalationMessageId(payload),
            instanceRecordId: instance.id,
            instanceId: (instance as any).instanceId,
            token: (instance as any).token,
            apiUrl: safeInstanceApiUrl,
          });

          console.log(`[MerchantMode] ✅ Handled: ${merchantResult.action}`);
          return { success: true, message: `Merchant mode: ${merchantResult.action}` };
        } else {
          // F5 AUDIT: Explicitly log that this phone was classified as CUSTOMER
          console.log(`[Classify] 👤 CUSTOMER detected: ***${customerPhone.slice(-4)} (merchant ${instance.merchantId}) — entering customer flow`);
        }
      }
    } catch (escErr) {
      // CRITICAL: Do NOT silently fall through to customer flow on merchant detection failure.
      // If merchant detection fails, we risk treating the merchant as a customer.
      console.error('[Webhook] 🔴 CRITICAL: Merchant mode check failed — blocking message to prevent misclassification:', escErr);
      return { success: false, message: 'Merchant classification failed — message blocked to prevent misrouting' };
    }

    const customerText = extractMessageText(payload);
    if (!groupChatId && customerText) {
      const {
        isOptInRequest,
        isOptOutRequest,
        recordCustomerMarketingDecision,
      } = await import('../automation/campaign-guard');
      const decision = isOptOutRequest(customerText)
        ? 'withdrawn'
        : isOptInRequest(customerText) ? 'granted' : null;
      if (decision) {
        const interactiveTypes = new Set([
          'buttonsResponseMessage',
          'templateButtonsReplyMessage',
          'listResponseMessage',
          'interactiveButtonsResponse',
        ]);
        const decisionReceipt = await recordCustomerMarketingDecision({
          merchantId: instance.merchantId,
          phone: customerPhone,
          decision,
          source: payload.sourceMessageType === 'interactive' || interactiveTypes.has(payload.messageData.typeMessage)
            ? 'interactive_control'
            : 'whatsapp_text',
          provider: payload.sourceProvider || 'green_api',
          providerEventId: payload.idMessage,
          evidenceText: customerText,
          occurredAt: new Date(payload.timestamp * 1000),
        });
        const { sendMerchantWhatsApp } = await import('../channels/whatsapp/service');
        const confirmation = await sendMerchantWhatsApp({
          merchantId: instance.merchantId,
          instanceRecordId: instance.id,
          idempotencyKey: decisionReceipt.confirmationIdempotencyKey,
          kind: 'text',
          to: replyTarget,
          text: decision === 'withdrawn'
            ? 'تم إيقاف الرسائل التسويقية. لإعادة الاشتراك بإرادتك أرسل «اشترك في العروض».'
            : 'تم تسجيل موافقتك على الرسائل التسويقية. يمكنك إيقافها في أي وقت بإرسال «إلغاء الاشتراك».',
          retryFailed: true,
        });
        if (!confirmation.accepted) {
          return { success: false, message: 'Marketing consent confirmation delivery is pending' };
        }
        return {
          success: true,
          message: decision === 'withdrawn'
            ? 'Customer marketing opt-out recorded'
            : 'Customer marketing consent recorded',
        };
      }
    }

    // SEC-FIX: Verify merchant has active subscription before processing
    const subscription = await getActiveSubscriptionByMerchantId(instance.merchantId);
    if (!subscription) {
      console.warn(`[Webhook] No active subscription for merchant ${instance.merchantId} — dropping message`);
      logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, status: 'failed', failureReason: 'subscription_expired', source: 'webhook' });
      return {
        success: false,
        message: 'Merchant subscription expired or inactive',
        businessRejection: 'subscription_inactive',
      };
    }
    
    // Get bot settings for response customization
    const botSettings = await getBotSettings(instance.merchantId);
    
    // ── GROUP CONVERSATION ISOLATION ──
    // Group messages get their own conversation (by group ID), completely separate
    // from any private chat. This prevents history leakage between channels.
    // Private chats continue using the customer's personal phone.
    let conversationPhone = groupChatId
      ? `group_${groupChatId.split('@')[0]}`  // e.g. "group_120363043968066561"
      : customerPhone;
    const conversationName = groupChatId
      ? (payload.senderData.chatName || 'جروب واتساب')
      : customerName;
    
    // GUARD: Prevent ER_DATA_TOO_LONG — customerPhone column is varchar(50)
    if (conversationPhone.length > 50) {
      console.warn(`[Webhook] ⚠️ conversationPhone too long (${conversationPhone.length} chars): "${conversationPhone}" — truncating to 50`);
      conversationPhone = conversationPhone.substring(0, 50);
    }
    
    const conversationId = await getOrCreateConversation({
      merchantId: instance.merchantId,
      customerPhone: conversationPhone,
      customerName: conversationName,
      chatJid,
      customerLid,
    });
    
    console.log('[Webhook] Conversation ID:', conversationId, groupChatId ? `(GROUP conv — isolated from private)` : '');

    // Check if bot should respond based on settings
    const { shouldRespond, reason } = await shouldBotRespond(instance.merchantId);
    
    if (!shouldRespond) {
      console.log('[Webhook] Bot should not respond:', reason);
      
      // FIX-5: Save the incoming message so merchant sees it in dashboard
      // Extract media URLs for images/documents sent during OOH
      let oohImageUrl: string | null = null;
      let oohMediaUrl: string | null = null;
      let oohMsgType: 'text' | 'image' | 'document' = 'text';
      if (payload.messageData.typeMessage === 'imageMessage') {
        const dlUrl = sanitizeInboundMediaUrl(payload.messageData.downloadUrl || payload.messageData.fileMessageData?.downloadUrl, payload.sourceProvider);
        if (dlUrl) {
          oohImageUrl = dlUrl; oohMediaUrl = dlUrl; oohMsgType = 'image';
        }
      } else if (payload.messageData.typeMessage === 'documentMessage' || payload.messageData.typeMessage === 'videoMessage') {
        const dlUrl = sanitizeInboundMediaUrl(payload.messageData.downloadUrl || payload.messageData.fileMessageData?.downloadUrl, payload.sourceProvider);
        if (dlUrl) {
          oohMediaUrl = dlUrl; oohMsgType = 'document';
        }
      }
      const oohMsg = await createMessage({
        conversationId,
        direction: 'incoming',
        messageType: oohMsgType,
        content: extractMessageText(payload) || '[media]',
        imageUrl: oohImageUrl,
        mediaUrl: oohMediaUrl,
        isProcessed: 0,
        externalId: payload.idMessage || null,
      });
      if (oohMsg?.id && (oohImageUrl || oohMediaUrl) && (payload as any).sourceProvider !== 'meta_cloud') {
        scheduleGreenMediaArchiveToSpaces({
          merchantId: instance.merchantId,
          messageId: oohMsg.id,
          mediaUrl: oohImageUrl || oohMediaUrl,
          kind: oohMsgType === 'image' ? 'image' : 'document',
          fileName: payload.messageData.fileName || payload.messageData.fileMessageData?.fileName,
        });
      }
      
      // Send out-of-hours message if configured
      if (reason === 'Outside working hours' || reason === 'Outside working days') {
        if (botSettings.outOfHoursMessage) {
          await sendResponseWithDelay({
            idempotencyKey: whatsAppEffectKey(instance.merchantId, instance.instanceId, oohMsg!.id, 'out_of_hours'),
            customerPhone: groupChatId || customerPhone,
            message: botSettings.outOfHoursMessage,
            delayMs: 1000,
            instanceId: instance.instanceId,
            token: instance.token,
            apiUrl: instance.apiUrl || undefined,
          });
          
          // FIX-D: Mark as processed after OOH message sent successfully
          if (oohMsg?.id) {
            try {
              const pool = await getPool();
              if (pool) {
                await pool.execute('UPDATE messages SET isProcessed = 1 WHERE id = ?', [oohMsg.id]);
              }
            } catch { /* non-blocking */ }
          }
        }
      }
      
      logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, status: 'dropped', failureReason: reason === 'Outside working hours' || reason === 'Outside working days' ? 'outside_working_hours' : 'auto_reply_disabled', failureDetails: reason, source: 'webhook' });
      return {
        success: true,
        message: 'Bot not responding: ' + reason
      };
    }

    // ── Human Takeover Check ──
    const { getConversationById: readOwnership } = await import('../db');
    let currentConv = await readOwnership(conversationId);
    if (!currentConv || currentConv.merchantId !== instance.merchantId) throw new Error('Conversation ownership unavailable');
    if (currentConv.humanTakeover) {
      let resumedHere = false;
      try {
        const transition = await transitionConversationOwnership(conversationId, { humanTakeover: 0 }, {
          merchantId: instance.merchantId, expectedVersion: currentConv.handoffVersion, reason: 'expired' });
        resumedHere = transition.changed;
      } catch (error) { if ((error as Error).message !== 'Conversation ownership changed') throw error; }
      currentConv = await readOwnership(conversationId);
      if (!currentConv || currentConv.merchantId !== instance.merchantId) throw new Error('Conversation ownership unavailable');
      if (currentConv.humanTakeover) {
        const expiresAt = currentConv.humanExpiresAt, takeoverAge = currentConv.humanTakeoverAt ? Date.now() - new Date(currentConv.humanTakeoverAt).getTime() : 0;
        // Human is still active — Sari stays silent, just save incoming message
        console.log(`[Takeover] Sari silent — human active until ${expiresAt || 'manual #start'} (age: ${Math.round(takeoverAge / 60000)}min)`);
        // Extract media URLs for images/documents sent during takeover
        let tkImageUrl: string | null = null;
        let tkMediaUrl: string | null = null;
        let tkMsgType: 'text' | 'image' | 'document' = 'text';
        if (payload.messageData.typeMessage === 'imageMessage') {
          const dlUrl = sanitizeInboundMediaUrl(payload.messageData.downloadUrl || payload.messageData.fileMessageData?.downloadUrl, payload.sourceProvider);
          if (dlUrl) {
            tkImageUrl = dlUrl; tkMediaUrl = dlUrl; tkMsgType = 'image';
          }
        } else if (payload.messageData.typeMessage === 'documentMessage' || payload.messageData.typeMessage === 'videoMessage') {
          const dlUrl = sanitizeInboundMediaUrl(payload.messageData.downloadUrl || payload.messageData.fileMessageData?.downloadUrl, payload.sourceProvider);
          if (dlUrl) {
            tkMediaUrl = dlUrl; tkMsgType = 'document';
          }
        }
        const tkMsg = await createMessage({
          conversationId,
          direction: 'incoming',
          messageType: tkMsgType,
          content: extractMessageText(payload) || '[media]',
          imageUrl: tkImageUrl,
          mediaUrl: tkMediaUrl,
          isProcessed: 0,
          externalId: payload.idMessage || null,
          aiResponse: null,
        });
        if (tkMsg?.id && (tkImageUrl || tkMediaUrl) && (payload as any).sourceProvider !== 'meta_cloud') {
          scheduleGreenMediaArchiveToSpaces({
            merchantId: instance.merchantId,
            messageId: tkMsg.id,
            mediaUrl: tkImageUrl || tkMediaUrl,
            kind: tkMsgType === 'image' ? 'image' : 'document',
            fileName: payload.messageData.fileName || payload.messageData.fileMessageData?.fileName,
          });
        }

        // ── Notify merchant about new customer message during takeover ──
        try {
          const { getMerchantById } = await import('../db');
          const merchant = await getMerchantById(instance.merchantId);
          const merchantPhone = (merchant as any)?.emergencyPhone || merchant?.phone;
          if (merchantPhone) {
            const normalizedMerchant = merchantPhone.replace(/[^0-9]/g, '');
            const normalizedCustomer = customerPhone.replace(/[^0-9]/g, '');
            // Don't notify if merchant IS the customer (loop prevention)
            if (normalizedMerchant !== normalizedCustomer) {
              const msgPreview = (extractMessageText(payload) || '[media]').substring(0, 200);
              const activeInst = (await getWhatsAppInstancesByMerchantId(instance.merchantId)).find((i: any) => i.status === 'active');
              if (activeInst) {
                const takeoverEffectKey = tkMsg?.id
                  ? whatsAppEffectKey(instance.merchantId, (activeInst as any).instanceId, tkMsg.id, 'takeover_alert')
                  : payload.idMessage
                    ? whatsAppEventEffectKey(instance.merchantId, (activeInst as any).instanceId, payload.idMessage, 'takeover_alert')
                    : undefined;
                await sendMessageWithCredentials(
                  (activeInst as any).instanceId,
                  (activeInst as any).token,
                  resolveGreenApiBaseUrl((activeInst as any).apiUrl),
                  merchantPhone,
                  `📩 *رسالة جديدة من العميل* ***${customerPhone.slice(-4)}:\n\n"${msgPreview}"\n\n💡 رد على هذه الرسالة بالجواب وسيوصله للعميل\n🛑 أو أرسل "لا ترد" لإيقاف التنبيهات`,
                  takeoverEffectKey ? { idempotencyKey: takeoverEffectKey } : undefined,
                );
              }
            }
          }
        } catch { /* Channel failure must not suppress the in-app alert. */ }
        try {
          // Also send in-app notification
          const { notifyNewMessage } = await import('../_core/notificationService');
          await notifyNewMessage(
            instance.merchantId,
            '📩 رسالة عميل أثناء التدخل',
            `العميل ***${customerPhone.slice(-4)} أرسل: "${(extractMessageText(payload) || '').substring(0, 80)}"`
          );
        } catch { /* non-blocking */ }

        return { success: true, message: 'Human takeover active — Sari silent' };
      }
      if (resumedHere) {
        try {
          const { notifyNewMessage } = await import('../_core/notificationService');
          await notifyNewMessage(instance.merchantId, 'المساعد الذكي ▶️',
            `العميل ***${customerPhone.slice(-4)} أرسل رسالة جديدة بعد انتهاء فترة التدخل. المساعد يستأنف الرد من سياق المحادثة المحدّث.`);
        } catch { /* Notification failure must not discard the new customer message. */ }
      }
    }
    const replyOwnershipVersion = currentConv.handoffVersion;

    // ── Welcome Message: Send to first-time customers ──
    let plannedWelcome: string | undefined;
    if (botSettings.welcomeMessage) {
      try {
        const existingMessages = await getMessagesByConversationId(conversationId);
        if (existingMessages.length === 0) {
          console.log(`[Webhook] 🎉 First-time customer ${customerPhone} — sending welcome message`);
          plannedWelcome = botSettings.welcomeMessage;
        }
      } catch (welcomeErr) {
        console.warn('[Webhook] Welcome message send failed:', welcomeErr);
      }
    }

    // Process message based on type
    let response: string;
    let incomingMsgId: number | undefined;
    let dispatchedEffectKeys: string[] = [];
    const presenceStartedAt = Date.now();

    // ── Human Presence: Mark read & start typing heartbeat for private Green API AI processing ──
    // Strictly guarded for Green API instances (never send non-Green tokens!)
    let heartbeat: { stop: () => void } | null = null;
    if ((instance.provider || 'green_api') === 'green_api' && (payload as any).sourceProvider !== 'meta_cloud' && !groupChatId) {
      try {
        const [{ sendTypingWithCredentials, readGreenChatWithCredentials }, { createGreenTypingHeartbeat }] = await Promise.all([
          import('../whatsapp'),
          import('../messaging/human-presence'),
        ]);
        const typingTarget = groupChatId || customerPhone;
        const greenApiUrl = resolveGreenApiBaseUrl(instance.apiUrl);
        void readGreenChatWithCredentials(
          instance.instanceId,
          instance.token,
          greenApiUrl,
          typingTarget,
          payload.idMessage
        ).catch(() => {});
        heartbeat = createGreenTypingHeartbeat(
          () => sendTypingWithCredentials(
            instance.instanceId,
            instance.token,
            greenApiUrl,
            typingTarget,
            { typingTime: 15000, typingType: 'text' }
          ),
          12_000
        );
      } catch { /* non-critical */ }
    }

    try {
      if (payload.messageData.typeMessage === 'voiceMessage' || payload.messageData.typeMessage === 'audioMessage') {
        // Voice message — downloadUrl can be at messageData.downloadUrl OR messageData.fileMessageData.downloadUrl
        const rawAudioDownloadUrl = payload.messageData.downloadUrl 
          || payload.messageData.fileMessageData?.downloadUrl
          || (payload.messageData as any).fileMessage?.downloadUrl;
        
        if (!rawAudioDownloadUrl) {
          console.error('[Webhook] No download URL for voice message. messageData keys:', Object.keys(payload.messageData));
          logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, customerName, messageType: 'voice', status: 'failed', failureReason: 'voice_no_url', failureDetails: `Keys: ${Object.keys(payload.messageData).join(',')}`, source: 'webhook' });
          return {
            success: false,
            message: 'No download URL for voice message'
          };
        }

        const audioDownloadUrl = sanitizeInboundMediaUrl(rawAudioDownloadUrl, payload.sourceProvider);
        if (!audioDownloadUrl) {
          console.warn('[Webhook] ⚠️ Untrusted or invalid voice URL blocked');
          logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, customerName, messageType: 'voice', status: 'failed', failureReason: 'voice_untrusted_url', source: 'webhook' });
          return {
            success: false,
            message: 'Untrusted download URL for voice message'
          };
        }
        
        console.log('[Webhook] Voice message download URL found:', audioDownloadUrl.substring(0, 80) + '...');
        
        // FIX-2: Pass externalId for dedup
        const voiceResult = await processVoiceMessageWebhook({
          merchantId: instance.merchantId,
          conversationId,
          customerPhone,
          customerName,
          audioUrl: audioDownloadUrl,
          externalId: payload.idMessage,
        });
        response = voiceResult.response;
        incomingMsgId = voiceResult.incomingMsgId;
        trackedIncomingMsgId = incomingMsgId;
      } else if (payload.messageData.typeMessage === 'imageMessage') {
        // ── Image Message → GPT-4o Vision ──
        const imageDownloadUrl = payload.messageData.downloadUrl
          || payload.messageData.fileMessageData?.downloadUrl
          || (payload.messageData as any).fileMessage?.downloadUrl;
        
        const caption = payload.messageData.fileMessageData?.caption
          || payload.messageData.caption
          || '';
        
        // PEN-IMG-02 FIX: Validate image URL to prevent SSRF
        const safeImageUrl = sanitizeInboundMediaUrl(imageDownloadUrl, payload.sourceProvider);
        if (imageDownloadUrl && !safeImageUrl) {
          console.warn('[Webhook] ⚠️ Untrusted or invalid image URL blocked');
        }
        
        if (!safeImageUrl) {
          // No valid image URL — process caption-only if available
          if (caption) {
            const captionResult = await processTextMessage({
              merchantId: instance.merchantId,
              conversationId,
              customerPhone,
              customerName,
              messageText: caption,
              externalId: payload.idMessage,
              isGroupMessage: !!groupChatId,
              senderName: groupChatId ? (payload.senderData.senderName || customerName) : undefined,
            });
            response = captionResult.response;
            incomingMsgId = captionResult.incomingMsgId;
          } else if (imageDownloadUrl) {
            // URL exists but untrusted — still acknowledge the image
            const imgAckResult = await processTextMessage({
              merchantId: instance.merchantId,
              conversationId,
              customerPhone,
              customerName,
              messageText: '[صورة من العميل]',
              externalId: payload.idMessage,
              isGroupMessage: !!groupChatId,
              senderName: groupChatId ? (payload.senderData.senderName || customerName) : undefined,
            });
            response = imgAckResult.response;
            incomingMsgId = imgAckResult.incomingMsgId;
          } else {
            logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, customerName, messageType: 'other', status: 'dropped', failureReason: 'image_no_url', failureDetails: `typeMessage: ${payload.messageData.typeMessage}`, source: 'webhook' });
            return { success: true, message: 'No download URL for image' };
          }
        } else {
          const messageText = caption || '[صورة من العميل — صفها وتفاعل معها]';
          
          console.log(`[Webhook] 🖼️ Image message with URL: ${safeImageUrl.substring(0, 80)}...${caption ? ` caption: ${caption.substring(0, 50)}` : ''}`);
          
          const imgResult = await processTextMessage({
            merchantId: instance.merchantId,
            conversationId,
            customerPhone,
            customerName,
            messageText,
            imageUrl: safeImageUrl,
            externalId: payload.idMessage,
            isGroupMessage: !!groupChatId,
            senderName: groupChatId ? (payload.senderData.senderName || customerName) : undefined,
            sourceProvider: payload.sourceProvider,
          });
          response = imgResult.response;
          incomingMsgId = imgResult.incomingMsgId;
        }
      } else if (payload.messageData.typeMessage === 'videoMessage') {
        // ── Video Message: NEVER pass video (.mp4) URLs into GPT-4o Vision image_url ──
        const videoDownloadUrl = payload.messageData.downloadUrl
          || payload.messageData.fileMessageData?.downloadUrl
          || (payload.messageData as any).fileMessage?.downloadUrl;
        const caption = String(
          payload.messageData.fileMessageData?.caption
          || payload.messageData.caption
          || ''
        ).trim();
        const safeVideoUrl = sanitizeInboundMediaUrl(videoDownloadUrl, payload.sourceProvider);

        if (!safeVideoUrl && !caption && !videoDownloadUrl) {
          logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, customerName, messageType: 'other', status: 'dropped', failureReason: 'video_no_url', failureDetails: `typeMessage: ${payload.messageData.typeMessage}`, source: 'webhook' });
          return { success: true, message: 'No download URL for video' };
        }

        const videoMessageText = caption
          ? `[فيديو من العميل]: ${caption}`
          : '[فيديو من العميل]';
        const videoResult = await processTextMessage({
          merchantId: instance.merchantId,
          conversationId,
          customerPhone,
          customerName,
          messageText: videoMessageText,
          mediaUrl: safeVideoUrl,
          externalId: payload.idMessage,
          isGroupMessage: !!groupChatId,
          senderName: groupChatId ? (payload.senderData.senderName || customerName) : undefined,
          sourceProvider: payload.sourceProvider,
        });
        response = videoResult.response;
        incomingMsgId = videoResult.incomingMsgId;
      } else if (payload.messageData.typeMessage === 'documentMessage') {
        // ── Document/File Message ──
        const docDownloadUrl = payload.messageData.downloadUrl
          || payload.messageData.fileMessageData?.downloadUrl
          || (payload.messageData as any).fileMessage?.downloadUrl;
        const docFileName = payload.messageData.fileMessageData?.fileName
          || (payload.messageData as any).fileName
          || 'document';
        const docCaption = payload.messageData.fileMessageData?.caption
          || payload.messageData.caption
          || '';

        const safeDocUrl = sanitizeInboundMediaUrl(docDownloadUrl, payload.sourceProvider);
        if (docDownloadUrl && !safeDocUrl) {
          console.warn('[Webhook] ⚠️ Untrusted or invalid document URL blocked');
        }

        const cleanDocName = String(docFileName || 'document').replace(/[\u0000-\u001f\u007f<>\[\]]/g, '').trim() || 'document';
        let messageText = docCaption || `[ملف: ${cleanDocName}]`;
        const isPdf = /\.pdf$/i.test(cleanDocName)
          || String(payload.messageData.fileMessageData?.mimeType || '').toLowerCase() === 'application/pdf';
        if (safeDocUrl && isPdf) {
          try {
            const { downloadPublicMedia } = await import('../security/download-media');
            const { data: pdfBuffer } = await downloadPublicMedia(safeDocUrl, 5 * 1024 * 1024);
            // Verify %PDF- magic bytes before parsing untrusted customer files
            if (pdfBuffer.length < 5 || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
              throw new Error('Invalid PDF signature');
            }
            const pdfParseMod: any = await import('pdf-parse');
            let rawExtracted = '';
            const parseWithTimeout = <T,>(promise: Promise<T>, timeoutMs = 6_000): Promise<T> =>
              Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                  const t = setTimeout(() => reject(new Error('PDF parse timeout')), timeoutMs);
                  t.unref?.();
                }),
              ]);
            if (typeof pdfParseMod.PDFParse === 'function') {
              const parser = new pdfParseMod.PDFParse({ data: pdfBuffer });
              try {
                const parsed = await parseWithTimeout(parser.getText({ first: 1, last: 20 }));
                rawExtracted = String((parsed as any)?.text || '');
              } finally {
                await parser.destroy().catch(() => {});
              }
            } else if (typeof pdfParseMod.default === 'function') {
              const parsed = await parseWithTimeout(pdfParseMod.default(pdfBuffer));
              rawExtracted = String((parsed as any)?.text || '');
            }
            const extractedText = rawExtracted
              .replace(/[\u0000-\u001f\u007f<>\[\]]/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 4000);
            if (extractedText) {
              messageText = `${messageText}\n\nمحتوى الملف المرفق من العميل: ${extractedText}`;
            }
          } catch (pdfErr: any) {
            console.warn('[Webhook] ⚠️ PDF extraction skipped (non-blocking):', pdfErr?.message);
          }
        }

        console.log(`[Webhook] 📎 Document message: ${docFileName}${safeDocUrl ? ` URL: ${safeDocUrl.substring(0, 80)}...` : ' (no URL)'}`);

        const docResult = await processTextMessage({
          merchantId: instance.merchantId,
          conversationId,
          customerPhone,
          customerName,
          messageText,
          mediaUrl: safeDocUrl,
          fileName: docFileName,
          externalId: payload.idMessage,
          isGroupMessage: !!groupChatId,
          senderName: groupChatId ? (payload.senderData.senderName || customerName) : undefined,
          sourceProvider: payload.sourceProvider,
        });
        response = docResult.response;
        incomingMsgId = docResult.incomingMsgId;
      } else {
        // Text message (and other types)
        let messageText = extractMessageText(payload);
        
        if (!messageText) {
          console.log('[Webhook] No text content in message, ignoring');
          logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, customerName, messageType: 'other', status: 'dropped', failureReason: 'no_text_content', failureDetails: `typeMessage: ${payload.messageData.typeMessage}`, source: 'webhook' });
          return {
            success: true,
            message: 'No text content in message'
          };
        }

        // Recover original quoted text via stanzaId when Green API omits quoted body
        if (messageText.startsWith('[رد على رسالة سابقة]\n')) {
          const stanzaId = extractQuotedStanzaId(payload);
          if (stanzaId && typeof findQuotedMessageTextByExternalId === 'function') {
            const recoveredQuote = await findQuotedMessageTextByExternalId(instance.merchantId, stanzaId);
            if (recoveredQuote) {
              const safeQuote = sanitizeForPrompt(recoveredQuote.substring(0, 300));
              messageText = messageText.replace('[رد على رسالة سابقة]', `[رد على رسالة: "${safeQuote}"]`);
            }
          }
        }

        // SEC-G1 FIX: Strip bot @mention from group messages before AI processing
        // WhatsApp mentions can appear as @phone or @DisplayName depending on the client
        if (groupChatId) {
          const botPhone = payload.instanceData.wid ? payload.instanceData.wid.split('@')[0] : '';
          if (botPhone) {
            // Strip @phone format (e.g. "@966501234567")
            messageText = messageText.replace(new RegExp(`@${botPhone}\\s*`, 'g'), '');
          }
          // Strip any remaining @mention tokens (WhatsApp uses invisible chars around mentions)
          // This catches @DisplayName mentions that don't contain the phone number
          messageText = messageText.replace(/\u200e/g, '').replace(/\u200f/g, '').trim();
          // If the message is now empty after stripping, use a default
          if (!messageText) {
            messageText = 'مرحبا';
          }
        }
        
        const textResult = await processTextMessage({
          merchantId: instance.merchantId,
          conversationId,
          customerPhone,
          customerName,
          messageText,
          externalId: payload.idMessage,
          isGroupMessage: !!groupChatId,
          senderName: groupChatId ? (payload.senderData.senderName || customerName) : undefined,
        });
        response = textResult.response;
        incomingMsgId = textResult.incomingMsgId;
      }
      trackedIncomingMsgId = incomingMsgId;
      
      // ── FIX-1: Send to WhatsApp FIRST, then save outgoing + mark processed ──
      // GAP-4 FIX: Reply to group chatId when triggered from mention/keyword group modes
      const { parseAICommands } = await import('../ai');
      const { buildReplyPlan, dispatchReplyPlan } = await import('../messaging/reply-plan');
      const { computeRemainingHumanDelayMs } = await import('../messaging/human-presence');
      const richReply = await parseAICommands(response, instance.merchantId);
      response = richReply.text;
      const voiceMessage = ['voiceMessage','audioMessage'].includes(payload.messageData.typeMessage);
      const voice = !groupChatId && voiceMessage && process.env.SARI_GEMINI_TTS_MODEL
        ? await (await import('../ai/sales-reply-audio')).salesReplyAudio(instance.merchantId, conversationId, incomingMsgId, response) : null;
      const replyPlan = buildReplyPlan({
        merchantId: instance.merchantId, instanceId: instance.id, providerAccount: instance.instanceId,
        eventId: payload.idMessage, conversationId, incomingMessageId: incomingMsgId, ownershipVersion: replyOwnershipVersion,
        to: groupChatId || customerPhone, text: response, welcome: plannedWelcome, media: voice ? [...richReply.media, voice] : richReply.media,
        humanMultiBubble: !groupChatId,
      });
      dispatchedEffectKeys = replyPlan.effects.map(e => e.idempotencyKey).filter(Boolean);
      if ((instance.provider || 'green_api') === 'green_api') {
        markGreenApiLiveReplyActive(instance.instanceId);
      }
      const deliveryDelayMs = computeRemainingHumanDelayMs(presenceStartedAt, (botSettings.responseDelay ?? 2) * 1000);
      const onBeforeBubble = !groupChatId && (instance.provider || 'green_api') === 'green_api' && payload.sourceProvider !== 'meta_cloud'
        ? async () => {
            const { sendTypingWithCredentials } = await import('../whatsapp');
            await sendTypingWithCredentials(
              instance.instanceId,
              instance.token,
              resolveGreenApiBaseUrl(instance.apiUrl),
              replyTarget,
              { typingTime: 4000, typingType: 'text' },
            );
          }
        : undefined;
      const delivery = await dispatchReplyPlan(replyPlan, deliveryDelayMs, {
        humanPacing: !groupChatId,
        allowScheduledDispatch: !groupChatId,
        responseText: response,
        typingTarget: replyTarget,
        ...(onBeforeBubble ? { onBeforeBubble } : {}),
      });
      if (delivery === 'human_takeover') return { success: true, message: 'Human takeover suppressed pending reply' };
      if (delivery === 'reply_reserved') return { success: true, message: 'Another reply owns this incoming message; pending reply suppressed' };
      if (delivery === 'scheduled') return { success: true, message: 'Reply scheduled for non-blocking paced delivery' };
    } finally {
      heartbeat?.stop();
    }
    
    // ── FIX-1: Save outgoing message + mark incoming as processed AFTER successful send ──
    try {
      const savedOutgoingMsg = await createMessage({
        conversationId,
        direction: 'outgoing',
        senderType: 'assistant',
        messageType: 'text',
        content: response,
        crmPurpose: groupChatId ? undefined : 'service',
        voiceUrl: null,
        isProcessed: 1,
        aiResponse: response,
      });

      if (savedOutgoingMsg?.id && dispatchedEffectKeys.length > 0) {
        try {
          const pool = await getPool();
          if (pool) {
            const placeholders = dispatchedEffectKeys.map(() => '?').join(',');
            await pool.execute(
              `UPDATE whatsapp_message_deliveries
                  SET message_id = ?
                WHERE merchant_id = ? AND idempotency_key IN (${placeholders}) AND message_id IS NULL`,
              [savedOutgoingMsg.id, instance.merchantId, ...dispatchedEffectKeys],
            );
          }
        } catch {
          // Best-effort delivery correlation
        }
      }
      
      // Subscription usage is settled once from the channel receipt by the reply quota ledger.
      
      // Mark incoming message as processed
      if (incomingMsgId) {
        const pool = await getPool();
        if (pool) {
          await pool.execute('UPDATE messages SET isProcessed = 1 WHERE id = ?', [incomingMsgId]);
        }
      }
    } catch (postSendErr) {
      const execution = currentInboundExecution();
      if (execution) execution.uncertainEffect = true;
      console.error('[Webhook] Post-send bookkeeping error (message WAS delivered):', postSendErr);
    }
    
    console.log('[Webhook] Message processed successfully');
    
    const msgType = (payload.messageData.typeMessage === 'voiceMessage' || payload.messageData.typeMessage === 'audioMessage') ? 'voice' : (payload.messageData.typeMessage === 'imageMessage' || payload.messageData.typeMessage === 'videoMessage') ? 'image' : 'text';
    logDelivery({ merchantId: instance.merchantId, instanceId, customerPhone, customerName, messageType: msgType as any, status: 'delivered', responseTimeMs: Date.now() - _deliveryStart, source: 'webhook' });
    
    // Supplementary actions are awaited. Orders are handled by saved agreement checkout before the main reply.
    try {
      const { selectAction, executeAction } = await import('../ai/action-selector');
      const { detectIntent } = await import('../ai/session-context');
      let messageText = extractMessageText(payload) || '';
      const actionHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
      if (incomingMsgId) {
        const historyPool = await getPool();
        if (historyPool) {
          const [historyRows] = await historyPool.execute<any[]>(`SELECT m.id, m.direction, m.content
            FROM messages m JOIN conversations c ON c.id = m.conversationId
            WHERE c.id = ? AND c.merchantId = ? AND m.id <= ? ORDER BY m.id DESC LIMIT 21`,
          [conversationId, instance.merchantId, incomingMsgId]);
          for (const row of historyRows.reverse()) {
            if (Number(row.id) === incomingMsgId) messageText = row.content || messageText;
            else actionHistory.push({ role: row.direction === 'incoming' ? 'user' : 'assistant', content: row.content || '' });
          }
        }
      }
      
      // Load profile read-only (profile already created by chatWithSari earlier)
      let actionProfile: any = null;
      try {
        const pool = await getPool();
        if (pool) {
          const [rows] = await pool.execute(
             `SELECT customer_tier, total_conversations, purchase_history, preferences
             FROM customer_profiles WHERE merchant_id = ? AND customer_phone = ? LIMIT 1`,
            [instance.merchantId, customerPhone]
          );
          const row = (rows as any[])[0];
          if (row) {
            actionProfile = {
              customerTier: row.customer_tier || 'new',
              totalConversations: row.total_conversations || 0,
              purchaseCount: Array.isArray(row.purchase_history) ? row.purchase_history.length
                : (() => { try { return JSON.parse(row.purchase_history || '[]').length || 0; } catch { return 0; } })(),
              preferences: row.preferences ? (typeof row.preferences === 'string' ? JSON.parse(row.preferences) : row.preferences) : {},
            };
          }
        }
      } catch { /* profile is supplementary */ }
      
      const realIntent = detectIntent(
        messageText,
        actionProfile?.totalConversations,
        actionProfile?.preferences?.buyingStage,
        actionHistory.filter(m => m.role === 'assistant').at(-1)?.content,
      );
      
      await selectAction({
        primaryReplyOwnsActions: !groupChatId,
        merchantId: instance.merchantId,
        customerMessage: messageText,
        botResponse: response,
        intent: realIntent,
        profile: actionProfile ? {
          customerTier: actionProfile.customerTier || 'new',
          totalConversations: actionProfile.totalConversations || 0,
          purchaseCount: actionProfile.purchaseCount || 0,
        } as Partial<CustomerProfile> : null,
        conversationHistory: actionHistory,
      }).then(async (action) => {
        if (action.type !== 'text_only') {
          console.log(`[ActionSelector] 🎯 Action selected: ${action.type} (intent: ${realIntent})`);
          await executeAction({
            action,
            merchantId: instance.merchantId,
            customerPhone: replyTarget,
            customerName: customerName || undefined,
            customerMessage: messageText || undefined,
            conversationId,
            incomingMessageId: incomingMsgId,
            instanceRecordId: instance.id,
            sendMessage: async (phone, msg) => {
              const sent = await sendMessageWithCredentials(
                instance.instanceId, instance.token,
                resolveGreenApiBaseUrl(instance.apiUrl),
                phone, msg
              );
              if (!sent.success) throw new Error('Supplementary delivery was not confirmed');
            },
          });
        }
      }).catch(() => {
        const execution = currentInboundExecution();
        if (execution) execution.uncertainEffect = true;
      });
    } catch {
      const execution = currentInboundExecution();
      if (execution) execution.uncertainEffect = true;
    }
    
    return {
      success: true,
      message: 'Message processed and response sent'
    };
  } catch (error: any) {
    // FIX-RACE: Duplicate webhook — another concurrent request already processed this message
    if (error instanceof DuplicateMessageError) {
      if (error.existingMessage?.isProcessed !== 1) {
        return { success: false, message: 'Unfinished incoming message requires review' };
      }
      console.log(`[Webhook] Duplicate webhook ignored — ${error.message}`);
      return { success: true, message: 'Duplicate webhook — already processed' };
    }
    
    console.error('[Webhook] Error handling webhook:', error);
    
    // Handle limit errors - try to notify customer using merchant's instance
    const customerPhone = webhookData?.senderData?.chatId ? extractPhoneNumber(webhookData.senderData.chatId) : null;
    const instanceId = webhookData?.instanceData?.idInstance?.toString();
    
    // Look up merchant instance for sending limit notifications from correct number
    let instance: any = null;
    if (instanceId) {
      try {
        instance = await getWhatsAppInstanceByInstanceId(instanceId);
      } catch (_) { /* ignore lookup errors in error handler */ }
    }
    
    // Helper: send limit notification using merchant's instance via canonical WhatsApp service
    const sendLimitNotification = async (message: string) => {
      if (!customerPhone || !instance?.merchantId) return;
      try {
        const accountKey = instance.instanceId || instanceId || String(instance.id);
        const limitEffectKey = trackedIncomingMsgId
          ? whatsAppEffectKey(instance.merchantId, accountKey, trackedIncomingMsgId, 'limit_notice')
          : webhookData?.idMessage
            ? whatsAppEventEffectKey(instance.merchantId, accountKey, String(webhookData.idMessage), 'limit_notice')
            : `limit_notice:${instance.merchantId}:${Date.now()}`;
        const { sendMerchantWhatsApp } = await import('../channels/whatsapp/service');
        await sendMerchantWhatsApp({
          merchantId: instance.merchantId,
          instanceRecordId: instance.id,
          to: customerPhone,
          kind: 'text',
          text: message,
          idempotencyKey: limitEffectKey,
        });
      } catch (sendError) {
        console.error('[Webhook] Failed to send limit notification:', sendError);
      }
    };
    
    if (error instanceof InboundBusinessLimitError && error.reason === 'conversation_limit' && customerPhone) {
      await sendLimitNotification('عذراً، لقد وصلنا للحد الأقصى من المحادثات الشهرية. سنعود للتواصل معك قريباً! 🙏');
      if (instance) logDelivery({ merchantId: instance.merchantId, instanceId: instanceId || '', customerPhone, status: 'failed', failureReason: 'conversation_limit', source: 'webhook' });
      return { success: false, message: 'Conversation limit reached', businessRejection: error.reason };
    }
    
    if (error instanceof InboundBusinessLimitError && error.reason === 'message_limit' && customerPhone) {
      await sendLimitNotification('عذراً، لقد وصلنا للحد الأقصى من الرسائل الشهرية. شكراً لتواصلك! 🙏');
      if (instance) logDelivery({ merchantId: instance.merchantId, instanceId: instanceId || '', customerPhone, status: 'failed', failureReason: 'message_limit', source: 'webhook' });
      return { success: false, message: 'Message limit reached', businessRejection: error.reason };
    }
    
    if (error.message === 'VOICE_LIMIT_REACHED' && customerPhone) {
      await sendLimitNotification('عذراً، لقد وصلنا للحد الأقصى من الرسائل الصوتية الشهرية. يمكنك إرسال رسالة نصية بدلاً من ذلك. 🙏');
      return { success: false, message: 'Voice message limit reached' };
    }
    
    return {
      success: false,
      message: error.message || 'Unknown error'
    };
  }
}
