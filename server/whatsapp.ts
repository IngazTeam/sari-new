import axios from 'axios';
import crypto from 'node:crypto';
import { inboundEffectKey, currentInboundExecution } from './messaging/inbound-context';
import { deriveGreenWebhookToken } from './channels/whatsapp/green-webhook-token';
import { buildGreenApiWebhookSettings, resolveGreenApiBaseUrl } from './whatsapp/green-api-safety';

/**
 * SSRF Guard — validates that a URL points to a legitimate Green API domain.
 * Prevents internal network access if DB is compromised.
 */
function assertGreenApiUrl(url: string): string {
  const parsed = new URL(url);
  const allowedHosts = ['api.green-api.com', 'api.greenapi.com'];
  const isAllowed = allowedHosts.some(h => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`));
  if (!isAllowed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new Error(`SSRF blocked: ${parsed.hostname} is not a Green API domain`);
  }
  return parsed.origin;
}

function isMetaCloudApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'graph.facebook.com'
      && !parsed.username && !parsed.password && !parsed.port
      && (parsed.pathname === '/' || parsed.pathname === '');
  } catch {
    return false;
  }
}

export type WhatsAppEffectOptions = { idempotencyKey: string };

async function sendTrackedStoredWhatsApp(
  providerInstanceId: string,
  accessToken: string,
  apiUrl: string,
  request: {
    to: string;
    kind: 'text' | 'image' | 'audio' | 'document';
    text?: string;
    mediaUrl?: string;
    fileName?: string;
  },
  effect?: WhatsAppEffectOptions
): Promise<{ success: boolean; messageId?: string; error?: string } | null> {
  const { getWhatsAppInstanceByInstanceId } = await import('./db');
  const instance = await getWhatsAppInstanceByInstanceId(providerInstanceId);
  if (!instance) return effect || currentInboundExecution() ? { success: false, error: 'instance_unavailable' } : null;
  const expectedProvider = isMetaCloudApiUrl(apiUrl) ? 'meta_cloud' : 'green_api';
  if (instance.status !== 'active' || (instance.provider || 'green_api') !== expectedProvider || instance.token !== accessToken) {
    return { success: false, error: 'WhatsApp connection is unavailable or credentials changed' };
  }
  const { sendMerchantWhatsApp } = await import('./channels/whatsapp/service');
  const result = await sendMerchantWhatsApp({
    merchantId: instance.merchantId,
    instanceRecordId: instance.id,
    idempotencyKey: effect?.idempotencyKey ?? inboundEffectKey() ?? `legacy:${crypto.randomUUID()}`,
    ...request,
  });
  return result.accepted && result.providerMessageId
    ? { success: true, messageId: result.providerMessageId }
    : { success: false, error: result.errorCode || 'WhatsApp provider rejected message' };
}

/**
 * PEN-MEDIA-01 FIX: Validate that media URLs are safe before sending to Green API.
 * Prevents SSRF via merchant-controlled product image/file URLs.
 */
function assertSafeMediaUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid media URL: ${url.substring(0, 50)}`);
  }

  // Only allow HTTP/HTTPS
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`SSRF blocked: non-HTTP protocol "${parsed.protocol}" in media URL`);
  }

  // Block internal/metadata/localhost IPs
  const hostname = parsed.hostname.toLowerCase();
  const blockedPatterns = [
    /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.|0\.)/,  // Private IPs
    /169\.254\./,                                                  // AWS metadata
    /^localhost$/i,
    /\.local$/i,
    /\.internal$/i,
    /^metadata\./i,
  ];
  if (blockedPatterns.some(p => p.test(hostname))) {
    throw new Error(`SSRF blocked: "${hostname}" is a restricted address`);
  }
}

/**
 * Green API WhatsApp Integration
 * 
 * This module provides functions to interact with Green API for WhatsApp messaging.
 * 
 * Required Environment Variables:
 * - GREEN_API_INSTANCE_ID: Your Green API instance ID
 * - GREEN_API_TOKEN: Your Green API token
 * 
 * Documentation: https://green-api.com/en/docs/
 */

interface GreenAPIConfig {
  instanceId: string;
  token: string;
}

function getGreenAPIConfig(): GreenAPIConfig {
  const instanceId = process.env.GREEN_API_INSTANCE_ID;
  const token = process.env.GREEN_API_TOKEN;

  if (!instanceId || !token) {
    throw new Error('GREEN_API_INSTANCE_ID and GREEN_API_TOKEN must be set in environment variables');
  }

  return { instanceId, token };
}

/** @deprecated Use canonical sendMerchantWhatsApp() instead of env-based legacy helpers. */
function getBaseURL(instanceId: string, method: string, token: string): string {
  return `https://api.green-api.com/waInstance${encodeURIComponent(instanceId)}/${method}/${encodeURIComponent(token)}`;
}

/**
 * @deprecated Use tenant-scoped WhatsApp workspace flows instead.
 * Get QR Code for WhatsApp connection
 * Returns base64 encoded QR code image
 */
export async function getQRCode(): Promise<{ qrCode: string; message: string }> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    // First, logout to get a new QR code
    await axios.get(getBaseURL(instanceId, 'logout', token));

    // Wait a bit for logout to complete
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Get QR code
    const response = await axios.get(getBaseURL(instanceId, 'qr', token));

    if (response.data && response.data.type === 'qrCode') {
      return {
        qrCode: response.data.message,
        message: 'Scan this QR code with WhatsApp to connect',
      };
    }

    throw new Error('Failed to get QR code');
  } catch (error: any) {
    console.error('Error getting QR code:', error);
    throw new Error(`Failed to get QR code: ${error.message}`);
  }
}

/**
 * @deprecated Use tenant-scoped WhatsApp workspace flows instead.
 * Get connection status
 * Returns the current WhatsApp connection status
 */
export async function getConnectionStatus(): Promise<{
  isConnected: boolean;
  status: string;
  phoneNumber?: string;
}> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    const response = await axios.get(getBaseURL(instanceId, 'getStateInstance', token));

    const isConnected = response.data.stateInstance === 'authorized';
    
    return {
      isConnected,
      status: response.data.stateInstance,
      phoneNumber: isConnected ? response.data.phoneNumber : undefined,
    };
  } catch (error: any) {
    console.error('Error getting connection status:', error);
    return {
      isConnected: false,
      status: 'error',
    };
  }
}

/**
 * @deprecated Use sendMerchantWhatsApp() instead.
 * Send text message
 */
export async function sendTextMessage(
  phoneNumber: string,
  message: string
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    // Format phone number (remove + and spaces)
    const formattedPhone = phoneNumber.replace(/[^0-9]/g, '');

    const response = await axios.post(getBaseURL(instanceId, 'sendMessage', token), {
      chatId: `${formattedPhone}@c.us`,
      message,
    });

    if (response.data && response.data.idMessage) {
      return {
        success: true,
        messageId: response.data.idMessage,
      };
    }

    return {
      success: false,
      error: 'Failed to send message',
    };
  } catch (error: any) {
    console.error('Error sending text message:', error);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * @deprecated Use sendMerchantWhatsApp() instead.
 * Send image with caption
 */
export async function sendImageMessage(
  phoneNumber: string,
  imageUrl: string,
  caption?: string
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    // Format phone number
    const formattedPhone = phoneNumber.replace(/[^0-9]/g, '');

    const response = await axios.post(getBaseURL(instanceId, 'sendFileByUrl', token), {
      chatId: `${formattedPhone}@c.us`,
      urlFile: imageUrl,
      fileName: 'image.jpg',
      caption: caption || '',
    });

    if (response.data && response.data.idMessage) {
      return {
        success: true,
        messageId: response.data.idMessage,
      };
    }

    return {
      success: false,
      error: 'Failed to send image',
    };
  } catch (error: any) {
    console.error('Error sending image:', error);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * @deprecated Use sendMerchantWhatsApp() instead.
 * Send audio file
 */
export async function sendAudioMessage(
  phoneNumber: string,
  audioUrl: string
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    // Format phone number
    const formattedPhone = phoneNumber.replace(/[^0-9]/g, '');

    const response = await axios.post(getBaseURL(instanceId, 'sendFileByUrl', token), {
      chatId: `${formattedPhone}@c.us`,
      urlFile: audioUrl,
      fileName: 'audio.ogg',
    });

    if (response.data && response.data.idMessage) {
      return {
        success: true,
        messageId: response.data.idMessage,
      };
    }

    return {
      success: false,
      error: 'Failed to send audio',
    };
  } catch (error: any) {
    console.error('Error sending audio:', error);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * @deprecated Use tenant-scoped setWebhookUrl() instead.
 * Set webhook URL for receiving messages
 */
export async function setWebhook(webhookUrl: string): Promise<{ success: boolean; error?: string }> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    await axios.post(getBaseURL(instanceId, 'setSettings', token), {
      webhookUrl,
      webhookUrlToken: '',
      outgoingWebhook: 'yes',
      stateWebhook: 'yes',
      incomingWebhook: 'yes',
      deviceWebhook: 'no',
    });

    return { success: true };
  } catch (error: any) {
    console.error('Error setting webhook:', error);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Process incoming webhook message
 */
export interface IncomingMessage {
  type: 'text' | 'image' | 'audio' | 'video' | 'document';
  from: string;
  message?: string;
  fileUrl?: string;
  caption?: string;
  timestamp: number;
}

export function parseWebhookMessage(webhookData: any): IncomingMessage | null {
  try {
    if (!webhookData || !webhookData.typeWebhook) {
      return null;
    }

    // Only process incoming messages
    if (webhookData.typeWebhook !== 'incomingMessageReceived') {
      return null;
    }

    const messageData = webhookData.messageData;
    if (!messageData) {
      return null;
    }

    const from = messageData.chatId.replace('@c.us', '');
    const timestamp = messageData.timestamp || Date.now();

    // Text message
    if (messageData.typeMessage === 'textMessage') {
      return {
        type: 'text',
        from,
        message: messageData.textMessageData?.textMessage || '',
        timestamp,
      };
    }

    // Image message
    if (messageData.typeMessage === 'imageMessage') {
      return {
        type: 'image',
        from,
        fileUrl: messageData.downloadUrl,
        caption: messageData.caption,
        timestamp,
      };
    }

    // Audio message
    if (messageData.typeMessage === 'audioMessage') {
      return {
        type: 'audio',
        from,
        fileUrl: messageData.downloadUrl,
        timestamp,
      };
    }

    // Video message
    if (messageData.typeMessage === 'videoMessage') {
      return {
        type: 'video',
        from,
        fileUrl: messageData.downloadUrl,
        caption: messageData.caption,
        timestamp,
      };
    }

    // Document message
    if (messageData.typeMessage === 'documentMessage') {
      return {
        type: 'document',
        from,
        fileUrl: messageData.downloadUrl,
        caption: messageData.caption,
        timestamp,
      };
    }

    return null;
  } catch (error) {
    console.error('Error parsing webhook message:', error);
    return null;
  }
}

/**
 * @deprecated Use sendTypingWithCredentials() instead.
 * Add typing indicator (simulate human behavior)
 * Uses Green API v5.44+ SendTyping endpoint (replaces deprecated sendChatStateTyping)
 */
export async function sendTypingIndicator(
  phoneNumber: string,
  durationSeconds: number = 3
): Promise<void> {
  try {
    const { instanceId, token } = getGreenAPIConfig();

    const formattedPhone = phoneNumber.replace(/[^0-9]/g, '');
    const typingTimeMs = Math.min(durationSeconds * 1000, 20000); // max 20s per API docs

    // Green API v5.44+: SendTyping with typingTime (1000-20000ms)
    // Auto-expires after typingTime — no need to call stop
    await axios.post(getBaseURL(instanceId, 'sendTyping', token), {
      chatId: `${formattedPhone}@c.us`,
      typingTime: typingTimeMs,
    });
  } catch (error) {
    console.error('Error sending typing indicator:', error);
  }
}

function formatGreenChatId(phoneNumber: string): string {
  if (phoneNumber.includes('@')) {
    return phoneNumber;
  }
  if (phoneNumber.startsWith('group_')) {
    return phoneNumber.replace('group_', '') + '@g.us';
  }
  return `${phoneNumber.replace(/[^0-9]/g, '')}@c.us`;
}

/**
 * Send typing or recording indicator with merchant-specific credentials.
 * Fire-and-forget — does NOT wait for duration. Just starts typing/recording.
 * Uses Green API v5.44+ SendTyping endpoint (replaces deprecated sendChatStateTyping).
 * The state auto-expires after typingTime or when the next message is sent.
 */
export async function sendTypingWithCredentials(
  instanceId: string,
  apiToken: string,
  apiUrl: string,
  phoneNumber: string,
  options?: { typingTime?: number; typingType?: 'text' | 'recording' }
): Promise<void> {
  try {
    const greenApiUrl = assertGreenApiUrl(apiUrl);
    const baseURL = `${greenApiUrl}/waInstance${encodeURIComponent(instanceId)}`;
    // BUG-G1 FIX: Support group chatIds (e.g. "120363XXX@g.us")
    const chatId = formatGreenChatId(phoneNumber);
    const endpoint = `${baseURL}/sendTyping/${encodeURIComponent(apiToken)}`;

    const rawTypingTime = Number.isFinite(options?.typingTime) ? Number(options!.typingTime) : 5000;
    const typingTime = Math.max(1000, Math.min(20000, Math.round(rawTypingTime)));
    const typingType: 'text' | 'recording' = options?.typingType === 'recording' ? 'recording' : 'text';

    console.log(`[WhatsApp] ✏️ Sending ${typingType} indicator (${typingTime}ms) to ***${chatId.replace(/@.*/, '').slice(-4)} via ${greenApiUrl}`);

    // Green API v5.44+: SendTyping with typingTime (clamped [1000, 20000]ms, default 5000ms)
    const response = await axios.post(endpoint, {
      chatId,
      typingTime,
      typingType,
    }, {
      timeout: 8_000,
      maxRedirects: 0,
    });

    console.log(`[WhatsApp] ✅ Typing indicator sent successfully. Status: ${response.status}, Data:`, JSON.stringify(response.data));
  } catch (error: any) {
    // Non-blocking — typing indicator is cosmetic
    const status = error?.response?.status;
    const data = error?.response?.data;
    console.error(`[WhatsApp] ❌ Typing indicator FAILED. Status: ${status}, Data:`, JSON.stringify(data), 'Error:', error?.message);
  }
}

/**
 * Mark a Green API chat (or specific incoming message) as read.
 * Non-blocking — failures are logged and never block AI reply delivery.
 */
export async function readGreenChatWithCredentials(
  instanceId: string,
  apiToken: string,
  apiUrl: string,
  phoneNumber: string,
  idMessage?: string
): Promise<void> {
  try {
    const greenApiUrl = assertGreenApiUrl(apiUrl);
    const chatId = formatGreenChatId(phoneNumber);
    const endpoint = `${greenApiUrl}/waInstance${encodeURIComponent(instanceId)}/readChat/${encodeURIComponent(apiToken)}`;
    const body = {
      chatId,
      ...(idMessage ? { idMessage } : {}),
    };
    await axios.post(endpoint, body, { timeout: 8_000, maxRedirects: 0 });
  } catch (error: any) {
    console.warn(`[WhatsApp] ⚠️ readChat failed (non-blocking):`, error?.message);
  }
}


/**
 * Send campaign messages to multiple recipients with random delay
 * @param recipients Array of phone numbers (format: 966XXXXXXXXX@c.us)
 * @param message Text message to send
 * @param imageUrl Optional image URL to send with message
 * @param minDelay Minimum delay in seconds (default: 3)
 * @param maxDelay Maximum delay in seconds (default: 6)
 * @returns Array of results for each recipient
 */
export async function sendCampaign(
  recipients: string[],
  message: string,
  imageUrl?: string,
  minDelay: number = 3,
  maxDelay: number = 6,
  beforeEach?: (phone: string) => Promise<boolean>,
): Promise<Array<{ phone: string; success: boolean; error?: string }>> {
  const results: Array<{ phone: string; success: boolean; error?: string }> = [];

  for (const phone of recipients) {
    if (beforeEach && !(await beforeEach(phone))) {
      results.push({ phone, success: false, error: 'suppressed' });
      continue;
    }
    try {
      // Send message (with image if provided)
      if (imageUrl) {
        await sendImageMessage(phone, imageUrl, message);
      } else {
        await sendTextMessage(phone, message);
      }

      results.push({ phone, success: true });

      // Random delay between messages (3-6 seconds by default)
      if (recipients.indexOf(phone) < recipients.length - 1) {
        const delay = Math.floor(Math.random() * (maxDelay - minDelay + 1) + minDelay) * 1000;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    } catch (error) {
      results.push({
        phone,
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  return results;
}


/**
 * Set Webhook URL for receiving incoming messages
 * This should be called after WhatsApp connection is established
 */
export async function setWebhookUrl(
  instanceId: string,
  apiToken: string,
  webhookUrl: string,
  apiUrl: string = 'https://api.green-api.com',
  webhookAuthorizationToken?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const greenApiUrl = assertGreenApiUrl(apiUrl);
    const baseURL = `${greenApiUrl}/waInstance${encodeURIComponent(instanceId)}`;
    const webhookToken = webhookAuthorizationToken || deriveGreenWebhookToken(instanceId, apiToken);
    if (webhookToken.length < 32) throw new Error('Webhook authorization token is too short');
    
    // Use the correct Green API endpoint: /setSettings/{apiToken}
    const response = await axios.post(
      `${baseURL}/setSettings/${encodeURIComponent(apiToken)}`,
      buildGreenApiWebhookSettings({
        webhookUrl,
        webhookUrlToken: `Bearer ${webhookToken}`,
      }),
    );

    console.log('[setWebhookUrl] Response:', response.data);

    if (response.data && response.data.saveSettings === true) {
      return { success: true };
    }

    // Green API sometimes returns 200 without saveSettings field
    if (response.status === 200) {
      console.log('[setWebhookUrl] Accepted (status 200)');
      return { success: true };
    }

    return {
      success: false,
      error: 'Unexpected response from Green API',
    };
  } catch (error: any) {
    console.error('[setWebhookUrl] Error:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data?.message || error.message,
    };
  }
}

/**
 * Get current webhook settings
 */
export async function getWebhookSettings(
  instanceId: string,
  apiToken: string,
  apiUrl: string = 'https://api.green-api.com'
): Promise<{ webhookUrl?: string; error?: string }> {
  try {
    const safeOrigin = assertGreenApiUrl(apiUrl);
    const baseURL = `${safeOrigin}/waInstance${encodeURIComponent(instanceId)}`;
    
    const response = await axios.get(`${baseURL}/getSettings/${encodeURIComponent(apiToken)}`);

    return {
      webhookUrl: response.data?.webhookUrl,
    };
  } catch (error: any) {
    console.error('Error getting webhook settings:', error.response?.data || error.message);
    return {
      error: error.response?.data?.message || error.message,
    };
  }
}


/**
 * Receive notification from Green API (Polling method)
 * This is used for free accounts that don't support webhooks
 * 
 * Documentation: https://green-api.com/en/docs/api/receiving/technology-http-api/ReceiveNotification/
 */
export async function receiveNotification(
  instanceId: string,
  apiToken: string,
  apiUrl: string = 'https://api.green-api.com'
): Promise<{ notification: any | null; receiptId: number | null; error?: string }> {
  try {
    const safeOrigin = assertGreenApiUrl(apiUrl);
    const baseURL = `${safeOrigin}/waInstance${encodeURIComponent(instanceId)}`;
    
    const response = await axios.get(`${baseURL}/receiveNotification/${encodeURIComponent(apiToken)}`, {
      timeout: 45000, // 45 seconds timeout for long polling
      headers: {
        'Connection': 'keep-alive',
      },
    });

    if (response.data) {
      return {
        notification: response.data.body,
        receiptId: response.data.receiptId,
      };
    }

    return { notification: null, receiptId: null };
  } catch (error: any) {
    // Timeout is normal for long polling - don't log as error
    if (error.code === 'ECONNABORTED' || error.message?.includes('timeout')) {
      return { notification: null, receiptId: null };
    }
    
    console.error('Error receiving notification:', error.response?.data || error.message);
    return {
      notification: null,
      receiptId: null,
      error: error.response?.data?.message || error.message,
    };
  }
}

/**
 * Delete notification from Green API queue after processing
 * 
 * Documentation: https://green-api.com/en/docs/api/receiving/technology-http-api/DeleteNotification/
 */
export async function deleteNotification(
  instanceId: string,
  apiToken: string,
  receiptId: number,
  apiUrl: string = 'https://api.green-api.com'
): Promise<{ success: boolean; error?: string }> {
  try {
    const safeOrigin = assertGreenApiUrl(apiUrl);
    const baseURL = `${safeOrigin}/waInstance${encodeURIComponent(instanceId)}`;
    
    const response = await axios.delete(`${baseURL}/deleteNotification/${encodeURIComponent(apiToken)}/${receiptId}`);

    return { success: response.data?.result === true };
  } catch (error: any) {
    console.error('Error deleting notification:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data?.message || error.message,
    };
  }
}


/**
 * Send text message with custom credentials (for polling system)
 */
export async function sendMessageWithCredentials(
  instanceId: string,
  apiToken: string,
  apiUrl: string,
  phoneNumber: string,
  message: string,
  effect?: WhatsAppEffectOptions
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    if (isMetaCloudApiUrl(apiUrl)) {
      const to = phoneNumber.replace(/\D/g, '');
      if (to.length < 8 || to.length > 15) return { success: false, error: 'Invalid WhatsApp destination' };
      const tracked = await sendTrackedStoredWhatsApp(instanceId, apiToken, apiUrl, {
        to,
        kind: 'text',
        text: message.slice(0, 4096),
      }, effect);
      return tracked || { success: false, error: 'Meta connection is not registered' };
    }
    const tracked = await sendTrackedStoredWhatsApp(instanceId, apiToken, apiUrl, {
      to: phoneNumber,
      kind: 'text',
      text: message.slice(0, 4096),
    }, effect);
    if (tracked) return tracked;
    const greenApiUrl = assertGreenApiUrl(apiUrl);
    const baseURL = `${greenApiUrl}/waInstance${encodeURIComponent(instanceId)}`;

    // GAP-4 FIX: Support group chatIds alongside personal phones
    // DB stores group conversations as "group_120363XXX" — convert to "120363XXX@g.us"
    // If phoneNumber already contains @, treat as pre-formatted chatId
    let chatId: string;
    if (phoneNumber.includes('@')) {
      chatId = phoneNumber;
    } else if (phoneNumber.startsWith('group_')) {
      chatId = phoneNumber.replace('group_', '') + '@g.us';
    } else {
      chatId = `${phoneNumber.replace(/[^0-9]/g, '')}@c.us`;
    }

    const response = await axios.post(`${baseURL}/sendMessage/${encodeURIComponent(apiToken)}`, {
      chatId,
      message,
    });

    if (response.data && response.data.idMessage) {
      return {
        success: true,
        messageId: response.data.idMessage,
      };
    }

    return {
      success: false,
      error: 'Failed to send message',
    };
  } catch (error: any) {
    console.error('Error sending message:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data?.message || error.message,
    };
  }
}


/**
 * Send file/document with custom credentials (for AI bot rich responses)
 * Supports PDF, DOCX, images, and any file accessible via URL.
 * Uses Green API sendFileByUrl endpoint.
 */
export async function sendFileWithCredentials(
  instanceId: string,
  apiToken: string,
  apiUrl: string,
  phoneNumber: string,
  fileUrl: string,
  fileName: string,
  caption?: string,
  effect?: WhatsAppEffectOptions
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    if (isMetaCloudApiUrl(apiUrl)) {
      assertSafeMediaUrl(fileUrl);
      const to = phoneNumber.replace(/\D/g, '');
      if (to.length < 8 || to.length > 15) return { success: false, error: 'Invalid WhatsApp destination' };
      const lowerName = fileName.toLowerCase();
      const type = /\.(?:jpe?g|png|gif|webp)$/.test(lowerName) ? 'image'
        : /\.(?:ogg|opus|mp3|m4a|aac|wav)$/.test(lowerName) ? 'audio'
        : 'document';
      const tracked = await sendTrackedStoredWhatsApp(instanceId, apiToken, apiUrl, {
        to,
        kind: type,
        mediaUrl: fileUrl,
        text: caption && type !== 'audio' ? caption.slice(0, 1024) : undefined,
        fileName: type === 'document' ? fileName.slice(0, 240) : undefined,
      }, effect);
      return tracked || { success: false, error: 'Meta connection is not registered' };
    }
    const lowerName = fileName.toLowerCase();
    const trackedType = /\.(?:jpe?g|png|gif|webp)$/.test(lowerName) ? 'image'
      : /\.(?:ogg|opus|mp3|m4a|aac|wav)$/.test(lowerName) ? 'audio'
      : 'document';
    const tracked = await sendTrackedStoredWhatsApp(instanceId, apiToken, apiUrl, {
      to: phoneNumber,
      kind: trackedType,
      mediaUrl: fileUrl,
      text: caption,
      fileName,
    }, effect);
    if (tracked) return tracked;
    const greenApiUrl = assertGreenApiUrl(apiUrl);
    assertSafeMediaUrl(fileUrl); // PEN-MEDIA-01: Block SSRF via file URLs
    const baseURL = `${greenApiUrl}/waInstance${encodeURIComponent(instanceId)}`;
    // BUG-G2 FIX: Support group chatIds (e.g. "120363XXX@g.us")
    let chatId: string;
    if (phoneNumber.includes('@')) {
      chatId = phoneNumber;
    } else if (phoneNumber.startsWith('group_')) {
      chatId = phoneNumber.replace('group_', '') + '@g.us';
    } else {
      chatId = `${phoneNumber.replace(/[^0-9]/g, '')}@c.us`;
    }

    console.log(`[WhatsApp] 📎 Sending file "${fileName}" to ***${chatId.slice(-12)}`);

    const response = await axios.post(`${baseURL}/sendFileByUrl/${encodeURIComponent(apiToken)}`, {
      chatId,
      urlFile: fileUrl,
      fileName,
      caption: caption || '',
    });

    if (response.data && response.data.idMessage) {
      console.log(`[WhatsApp] ✅ File sent successfully: ${response.data.idMessage}`);
      return {
        success: true,
        messageId: response.data.idMessage,
      };
    }

    return {
      success: false,
      error: 'Failed to send file',
    };
  } catch (error: any) {
    console.error('[WhatsApp] ❌ Error sending file:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data?.message || error.message,
    };
  }
}


/**
 * Send image with custom credentials (for AI bot product photos)
 * Wrapper around sendFileByUrl optimized for images with captions.
 */
export async function sendImageWithCredentials(
  instanceId: string,
  apiToken: string,
  apiUrl: string,
  phoneNumber: string,
  imageUrl: string,
  caption?: string,
  effect?: WhatsAppEffectOptions
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  let fileName = 'product.jpg';
  try {
    const ext = new URL(imageUrl).pathname.split('.').pop()?.toLowerCase() || 'jpg';
    fileName = `product.${['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext) ? ext : 'jpg'}`;
  } catch {
    // sendFileWithCredentials performs the authoritative URL validation.
  }
  return sendFileWithCredentials(instanceId, apiToken, apiUrl, phoneNumber, imageUrl, fileName, caption, effect);
}


/**
 * Clear Webhook URL to enable polling mode
 * This is required for free Green API accounts that don't support webhooks
 * 
 * Documentation: https://green-api.com/en/docs/api/account/SetSettings/
 */
export async function clearWebhookUrl(
  instanceId: string,
  apiToken: string,
  apiUrl: string = 'https://api.green-api.com'
): Promise<{ success: boolean; error?: string }> {
  try {
    const greenApiUrl = assertGreenApiUrl(apiUrl);
    const baseURL = `${greenApiUrl}/waInstance${encodeURIComponent(instanceId)}`;
    
    console.log(`[WhatsApp] Clearing webhook URL for instance ${instanceId}...`);
    
    // Clear webhook settings using setSettings endpoint
    // IMPORTANT: Keep incomingWebhook: 'yes' — it's required for polling to receive messages!
    const response = await axios.post(`${baseURL}/setSettings/${encodeURIComponent(apiToken)}`, {
      webhookUrl: '',
      webhookUrlToken: '',
      outgoingWebhook: 'yes',
      outgoingMessageWebhook: 'yes',
      outgoingAPIMessageWebhook: 'yes',
      incomingWebhook: 'yes',
      deviceWebhook: 'no',
      statusInstanceWebhook: 'no',
      stateWebhook: 'yes',
    });

    console.log('[WhatsApp] Clear webhook response:', response.data);

    if (response.data && response.data.saveSettings === true) {
      console.log(`[WhatsApp] Webhook URL cleared successfully for instance ${instanceId}`);
      return { success: true };
    }

    // Even if saveSettings is not explicitly true, check if the request succeeded
    if (response.status === 200) {
      console.log(`[WhatsApp] Webhook URL cleared (status 200) for instance ${instanceId}`);
      return { success: true };
    }

    return {
      success: false,
      error: 'Failed to clear webhook URL - unexpected response',
    };
  } catch (error: any) {
    console.error('[WhatsApp] Error clearing webhook URL:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data?.message || error.message,
    };
  }
}

/**
 * Legacy alias — callers reference sendWhatsAppMessage
 * Delegates to sendMessageWithCredentials when credentials are passed,
 * or sendTextMessage for env-based config.
 */
export const sendWhatsAppMessage = sendTextMessage;
