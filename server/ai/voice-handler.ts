/**
 * Voice Message Handler
 * Process voice messages using Whisper and respond with Sari
 */

import { transcribeAudio } from './openai';
import { scheduleGreenMediaArchiveToSpaces } from '../whatsapp/media-archive';
import { sql } from 'drizzle-orm';
import { markCrmMessage } from '../integrations/byaan-crm-message';
import { downloadPublicMedia } from '../security/download-media';
import { chatWithSari } from './sari-personality';
import {
  createMessage,
  getActiveSubscriptionByMerchantId,
  getMerchantById,
  getPlanById,
  incrementSubscriptionUsage,
} from '../db';
import { TRIAL_USAGE_LIMITS } from '../usage-tracking';

/**
 * Process voice message from customer
 */
export async function processVoiceMessage(params: {
  merchantId: number;
  conversationId: number;
  customerPhone: string;
  customerName?: string;
  audioUrl: string;
  externalId?: string; // FIX-2: Green API idMessage for dedup
  existingIncomingMessageId?: number;
}): Promise<{
  transcription: string;
  response: string;
  incomingMsgId?: number;
}> {
  // FIX-VOICE-EARLY: Save placeholder BEFORE download/transcribe.
  // If download or Whisper fails, the row exists with externalId → dedup protected,
  // and the catch in greenapi.ts can UPDATE it to isProcessed=1.
  const placeholderMsg = params.existingIncomingMessageId
    ? { id: params.existingIncomingMessageId }
    : await createMessage({
        conversationId: params.conversationId,
        direction: 'incoming',
        messageType: 'voice',
        content: '[رسالة صوتية — جاري المعالجة]',
        voiceUrl: params.audioUrl,
        isProcessed: 0,
        externalId: params.externalId || null,
        aiResponse: null,
      });

  try {
    console.log('[Voice Handler] Processing voice message');

    // Download audio file
    const audioBuffer = await downloadAudio(params.audioUrl);
    
    // Transcribe using Whisper
    console.log('[Voice Handler] Transcribing audio...');
    const transcription = await transcribeAudio(audioBuffer, {
      merchantId: params.merchantId,
      ...(process.env.SARI_WHISPER_AUTO_DETECT === 'true' ? {} : { language: 'ar' }), // Arabic by default unless auto-detect is enabled
    });
    

    // UPDATE placeholder with actual transcription
    if (placeholderMsg?.id) {
      scheduleGreenMediaArchiveToSpaces({
        merchantId: params.merchantId,
        messageId: placeholderMsg.id,
        mediaUrl: params.audioUrl,
        kind: 'voice',
      });
      const { getDb } = await import('../db/connection');
      const database = await getDb();
      if (database) {
        await database.transaction(async tx=>{
          await tx.execute(sql`UPDATE messages SET content=${transcription} WHERE id=${placeholderMsg.id} AND conversationId=${params.conversationId}
            AND EXISTS(SELECT 1 FROM conversations WHERE id=${params.conversationId} AND merchantId=${params.merchantId})`);
          await markCrmMessage(tx,placeholderMsg.id,params.conversationId,'service');
        });
      }
    }

    // Generate response using Sari
    console.log('[Voice Handler] Generating AI response...');
    const response = await chatWithSari({
      merchantId: params.merchantId,
      customerPhone: params.customerPhone,
      customerName: params.customerName,
      message: transcription,
      conversationId: params.conversationId,
      incomingMessageId: placeholderMsg?.id,
    });


    // NOTE: Outgoing message save + isProcessed update moved to caller
    // (ensures we don't mark as processed before WhatsApp delivery succeeds)

    return {
      transcription,
      response,
      incomingMsgId: placeholderMsg?.id,
    };
  } catch (error: any) {
    console.error('[Voice Handler] Error processing voice message:', error);
    throw new Error(`Failed to process voice message: ${error.message}`);
  }
}

/**
 * Download audio file from URL
 */
async function downloadAudio(url: string): Promise<Buffer> {
  return (await downloadPublicMedia(url)).data;
}

/**
 * Check if voice message processing is enabled for merchant
 */
export async function isVoiceProcessingEnabled(merchantId: number): Promise<boolean> {
  try {
    // Get merchant subscription
    const merchant = await getMerchantById(merchantId);
    if (!merchant) {
      return false;
    }

    const subscription = await getActiveSubscriptionByMerchantId(merchantId);
    if (!subscription || (subscription.status !== 'active' && subscription.status !== 'trial')) {
      return false;
    }

    // Check plan limits
    const limit = !subscription.planId && subscription.status === 'trial'
      ? TRIAL_USAGE_LIMITS.maxVoiceMessages
      : (await getPlanById(subscription.planId))?.voiceMessageLimit;
    if (limit == null) return false;

    // Check if voice message limit is available
    if (limit === 0) {
      return false;
    }

    // Check current usage (assuming we track this)
    // For now, return true if plan allows voice messages
    return limit === -1 || limit > 0;
  } catch (error) {
    console.error('Error checking voice processing status:', error);
    return false;
  }
}

/**
 * Increment voice message usage counter
 */
export async function incrementVoiceMessageUsage(merchantId: number): Promise<void> {
  try {
    const subscription = await getActiveSubscriptionByMerchantId(merchantId);
    if (!subscription) {
      return;
    }

    await incrementSubscriptionUsage(subscription.id, 0, 1, 0);
    console.log(`[Voice Handler] Incremented voice usage for merchant ${merchantId}`);
  } catch (error) {
    console.error('Error incrementing voice usage:', error);
  }
}

/**
 * Check if merchant has reached voice message limit
 */
export async function hasReachedVoiceLimit(merchantId: number): Promise<boolean> {
  try {
    const subscription = await getActiveSubscriptionByMerchantId(merchantId);
    if (!subscription || (subscription.status !== 'active' && subscription.status !== 'trial')) {
      return true; // No active subscription = limit reached
    }

    const limit = !subscription.planId && subscription.status === 'trial'
      ? TRIAL_USAGE_LIMITS.maxVoiceMessages
      : (await getPlanById(subscription.planId))?.voiceMessageLimit;
    if (limit == null) return true;

    const currentUsage = subscription.voiceMessagesUsed || 0;
    
    // Check if limit reached
    return limit !== -1 && currentUsage >= limit;
  } catch (error) {
    console.error('Error checking voice limit:', error);
    return true; // Fail safe: assume limit reached on error
  }
}
