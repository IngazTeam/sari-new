import type { Pool, PoolConnection } from 'mysql2/promise';
import { campaignDeliveryEvidence } from '../../campaign-delivery-evidence';
import { validCampaignTransportInput, canRetryCampaignTransport, withCampaignTransportAuthority } from '../../campaign-transport';
import { getPool, getPrimaryWhatsAppInstance, getWhatsAppInstanceById } from '../../db';
import { assertRuntimeSchema } from '../../db/schema-readiness';
import { getWhatsAppProvider } from './providers';
import { currentInboundExecution } from '../../messaging/inbound-context';
import { whatsAppEventEffectKey } from './effect-key';
import { ReplyMediaReviewRequired } from '../../messaging/reply-media-provenance';
import type {
  SendMerchantWhatsAppInput,
  WhatsAppDeliveryStatus,
  WhatsAppProviderConfig,
  WhatsAppProviderKind,
} from './types';

const IDEMPOTENCY_PATTERN = /^[a-zA-Z0-9:_-]{16,100}$/;
const STATUS_RANK: Record<WhatsAppDeliveryStatus, number> = {
  received: 0,
  queued: 1,
  sent: 2,
  delivered: 3,
  read: 4,
  failed: 5,
};

export class WhatsAppDeliveryStateError extends Error {
  readonly code = 'delivery_outcome_unknown';

  constructor() {
    super('WhatsApp provider outcome could not be persisted safely');
    this.name = 'WhatsAppDeliveryStateError';
  }
}

async function ensureChannelSchema() {
  await assertRuntimeSchema('WhatsApp channel', [
    { table: 'whatsapp_instances', columns: ['provider', 'phone_number_id', 'provider_account_id'] },
    { table: 'whatsapp_message_deliveries', columns: ['idempotency_key', 'provider_message_id', 'status', 'request_json'],
      uniqueIndexes: [{ name: 'uq_whatsapp_provider_message', columns: ['merchant_id', 'instance_id', 'provider', 'direction', 'provider_message_id'] }] },
  ]);
}

function toProviderConfig(instance: any): WhatsAppProviderConfig {
  return {
    provider: (instance.provider || 'green_api') as WhatsAppProviderKind,
    instanceId: String(instance.instanceId),
    token: String(instance.token),
    apiUrl: instance.apiUrl,
    phoneNumberId: instance.phoneNumberId,
    providerAccountId: instance.providerAccountId,
  };
}

function validateSendInput(input: SendMerchantWhatsAppInput): void {
  if (!Number.isInteger(input.merchantId) || input.merchantId <= 0) throw new Error('Invalid merchant');
  if (!IDEMPOTENCY_PATTERN.test(input.idempotencyKey) && !validCampaignTransportInput(input)) throw new Error('Invalid WhatsApp idempotency key');
  if (input.kind === 'text' && (!input.text?.trim() || input.text.length > 4096)) throw new Error('Text must contain 1-4096 characters');
  if (input.text && input.kind !== 'text' && input.text.length > 1024) throw new Error('Media caption exceeds 1024 characters');
  if (input.kind !== 'text' && input.kind !== 'template' && !input.mediaUrl) throw new Error('Media URL is required');
}

export async function sendMerchantWhatsApp(input: SendMerchantWhatsAppInput): Promise<{
  accepted: boolean;
  duplicate: boolean;
  status: WhatsAppDeliveryStatus;
  providerMessageId?: string;
  errorCode?: string;
}> {
  const execution = currentInboundExecution();
  try {
    const guard = input.replyGuard;
    const pool = guard?.incomingMessageId ? await getPool() : null;
    const { withStoredUnderstanding } = await import('../../ai/conversation-understanding');
    const result = pool && guard?.incomingMessageId
      ? await withStoredUnderstanding(pool, { merchantId: input.merchantId, conversationId: guard.conversationId,
        incomingMessageId: guard.incomingMessageId, customerPhone: input.to }, () => dispatchMerchantWhatsApp(input))
      : await dispatchMerchantWhatsApp(input);
    if (input.replyGuard?.incomingMessageId) {
      const { reconcileOrdinaryReplyUsage } = await import('../../ai/ordinary-reply-usage');
      await reconcileOrdinaryReplyUsage(input.merchantId, input.replyGuard.incomingMessageId);
    }
    if (execution && !result.accepted) execution.uncertainEffect = true;
    return result;
  } catch (error) {
    if (execution) execution.uncertainEffect = true;
    throw error;
  }
}

async function dispatchMerchantWhatsApp(input: SendMerchantWhatsAppInput): Promise<{
  accepted: boolean; duplicate: boolean; status: WhatsAppDeliveryStatus; providerMessageId?: string; errorCode?: string;
}> {
  const campaignTransport = (typeof input.idempotencyKey === 'string' && input.idempotencyKey.startsWith('campaign:')) || !!input.campaignGuard;
  if (campaignTransport && !validCampaignTransportInput(input))
    return {accepted:false,duplicate:false,status:'failed',errorCode:'campaign_authority_suppressed'};
  validateSendInput(input);
  const crmReplyTransport=input.idempotencyKey.startsWith('crm_reply:')||!!input.crmReplyGuard;
  if(crmReplyTransport&&(!input.crmReplyGuard||!input.idempotencyKey.startsWith('crm_reply:')||input.retryFailed))
    return {accepted:false,duplicate:false,status:'failed',errorCode:'crm_reply_suppressed'};
  // Old clients must restore history and create a reviewed document, never bypass it.
  if (input.idempotencyKey.startsWith('quotation:'))
    return {accepted:false,duplicate:false,status:'failed',errorCode:'quotation_legacy_retired'};
  const orderNoticeTransport=input.idempotencyKey.startsWith('order-status:')||!!input.orderNoticeGuard;
  if(orderNoticeTransport){const {validOrderNoticeTransport}=await import('../../order-notification-dispatch');if(!validOrderNoticeTransport(input))return {accepted:false,duplicate:false,status:'failed',errorCode:'order_notice_authority_suppressed'};}
  const promotionTransport=input.idempotencyKey.startsWith('promotion:v1:')||!!input.promotionGuard;
  if(promotionTransport){const {validPromotionBannerTransport}=await import('../../promotion-banner-transport');if(!validPromotionBannerTransport(input))return {accepted:false,duplicate:false,status:'failed',errorCode:'promotion_banner_suppressed'};}
  const cartReminderTransport=input.idempotencyKey.startsWith('cart-reminder:')||!!input.cartReminderGuard;
  if(cartReminderTransport){const {validCartReminderTransport}=await import('../../abandoned-cart-reminder-transport');if(!validCartReminderTransport(input))return {accepted:false,duplicate:false,status:'failed',errorCode:'cart_reminder_authority_suppressed'};}
  const calendlyTransport=input.idempotencyKey.startsWith('calendly:')||!!input.calendlyGuard;
  if(calendlyTransport){const {validCalendlyNotificationTransport}=await import('../../integrations/calendly-notification');if(!validCalendlyNotificationTransport(input))return {accepted:false,duplicate:false,status:'failed',errorCode:'calendly_authority_suppressed'};}
  const wooOrderTransport = input.idempotencyKey.startsWith('woo-reviewed-notice:') || !!input.wooOrderGuard;
  if(wooOrderTransport){
    const {validWooOrderNotificationTransport}=await import('../../integrations/woocommerce-order-notification');
    if(!validWooOrderNotificationTransport(input))return {accepted:false,duplicate:false,status:'failed',errorCode:'woo_order_authority_suppressed'};
  }
  await ensureChannelSchema();
  const pool = await getPool();
  if (!pool) throw new Error('Database unavailable');
  const instance = input.instanceRecordId
    ? await getWhatsAppInstanceById(input.instanceRecordId)
    : await getPrimaryWhatsAppInstance(input.merchantId);
  if (!instance || instance.merchantId !== input.merchantId || instance.status !== 'active') {
    return { accepted: false, duplicate: false, status: 'failed', errorCode: 'instance_unavailable' };
  }
  const config = toProviderConfig(instance);
  const execution = currentInboundExecution();
  if (execution) {
    if (execution.merchantId !== input.merchantId) throw new Error('Inbound effect tenant mismatch');
    await execution.assertOwned();
  }

  const requestJson=JSON.stringify({ to: input.to, kind: input.kind, text: input.text, mediaUrl: input.mediaUrl,
    fileName:input.fileName,template:input.template,campaignGuard:input.campaignGuard });
  let reserved = false;
  if(orderNoticeTransport){
    const {reserveOrderNoticeDelivery}=await import('../../order-notification-dispatch');
    try{const outcome=await reserveOrderNoticeDelivery(input);if(!outcome.reserved)return outcome.result;reserved=true;}
    catch{return {accepted:false,duplicate:false,status:'failed',errorCode:'order_notice_authority_suppressed'};}
  }else try {
    // Lock the parent before FK validation takes an instance lock. Reply authority uses
    // merchant -> instance; a VALUES insert can take instance -> merchant and deadlock it.
    const [inserted] = await pool.execute<any>(
      `INSERT INTO whatsapp_message_deliveries
        (merchant_id, message_id, instance_id, provider, idempotency_key, direction, status, request_json)
       SELECT ?, ?, ?, ?, ?, 'outgoing', 'queued', ? FROM merchants WHERE id=? FOR SHARE`,
      [input.merchantId, input.messageId || null, instance.id, config.provider, input.idempotencyKey,
        JSON.stringify({ to: input.to, kind: input.kind, text: input.text, mediaUrl: input.mediaUrl, stockWatchGuard: input.stockWatchGuard, marketBriefId: input.marketBriefId,
          fileName: input.fileName, template: input.template, campaignGuard:input.campaignGuard, inboundJobId: execution?.id, escalationGuard: input.escalationGuard, sallaOrderGuard: input.sallaOrderGuard, wooOrderGuard:input.wooOrderGuard, calendlyGuard:input.calendlyGuard,cartReminderGuard:input.cartReminderGuard,orderNoticeGuard:input.orderNoticeGuard,
          replyGuard: input.replyGuard, promotionGuard:input.promotionGuard, salesOfferGuard: input.salesOfferGuard, salesReplyGuard: input.salesReplyGuard, quotationGuard: input.quotationGuard, coachingGuard: input.coachingGuard, onboardingGuard: input.onboardingGuard, staffReplyGuard:input.staffReplyGuard, crmReplyGuard:input.crmReplyGuard, staffVoiceGuard:input.staffVoiceGuard, staffCompatibilityGuard:input.staffCompatibilityGuard, staffCompatibilityVoiceGuard:input.staffCompatibilityVoiceGuard, bookingNoticeGuard: input.bookingNoticeGuard, appointmentReminderGuard: input.appointmentReminderGuard }), input.merchantId]
    );
    if (Number(inserted.affectedRows) !== 1) throw new Error('WhatsApp delivery reservation unavailable');
    reserved = true;
  } catch (error: any) {
    if (error?.code !== 'ER_DUP_ENTRY') throw error;
    const [rows] = await pool.execute(
      `SELECT status, provider_message_id, error_code, request_json FROM whatsapp_message_deliveries
       WHERE idempotency_key = ? AND merchant_id = ? LIMIT 1`,
      [input.idempotencyKey, input.merchantId]
    );
    const existing = (rows as any[])?.[0];
    if (!existing) throw error;
    const priorRequest = typeof existing.request_json === 'string' ? JSON.parse(existing.request_json) : existing.request_json;
    // This status is written exclusively before the provider is entered. Competing
    // restock workers can rearm it once after availability and consent return.
    if (input.stockWatchGuard && existing.error_code === 'stock_watch_suppressed' && existing.status === 'failed'
        && priorRequest?.stockWatchGuard?.id === input.stockWatchGuard.id
        && priorRequest.stockWatchGuard.source === input.stockWatchGuard.source && priorRequest.to === input.to
        && priorRequest.text === input.text && !existing.provider_message_id) {
      const { canDispatchStockWatch } = await import('../../ai/stock-watch');
      if (await canDispatchStockWatch(input)) {
        const [retry] = await pool.execute<any>(`UPDATE whatsapp_message_deliveries SET status='queued',error_code=NULL,status_updated_at=NOW()
          WHERE merchant_id=? AND idempotency_key=? AND instance_id=? AND status='failed' AND error_code='stock_watch_suppressed' AND provider_message_id IS NULL`,
          [input.merchantId,input.idempotencyKey,instance.id]);
        reserved = retry.affectedRows === 1;
      }
    }
    if(promotionTransport||priorRequest?.promotionGuard){const {samePromotionBannerRequest}=await import('../../promotion-banner-transport');if(!samePromotionBannerRequest(input,priorRequest))return {accepted:false,duplicate:true,status:'failed',errorCode:'promotion_banner_suppressed'};}
    if(cartReminderTransport){const {sameCartReminderRequest}=await import('../../abandoned-cart-reminder-transport');if(!sameCartReminderRequest(input,priorRequest))return {accepted:false,duplicate:true,status:'failed',errorCode:'cart_reminder_authority_suppressed'};}
    if(calendlyTransport){const {sameCalendlyNotificationRequest}=await import('../../integrations/calendly-notification');if(!sameCalendlyNotificationRequest(input,priorRequest))return {accepted:false,duplicate:true,status:'failed',errorCode:'calendly_authority_suppressed'};}
    // Removing the guard from a retry request cannot strip the durable reply's authority.
    if (!orderNoticeTransport && !priorRequest?.orderNoticeGuard && existing.status === 'failed' && !existing.provider_message_id && input.retryFailed && !input.replyGuard && !priorRequest?.replyGuard
        && !wooOrderTransport && !priorRequest?.wooOrderGuard && !calendlyTransport && !priorRequest?.calendlyGuard
        && !cartReminderTransport && !priorRequest?.cartReminderGuard && !promotionTransport && !priorRequest?.promotionGuard
        && (!priorRequest?.sallaOrderGuard || !!input.sallaOrderGuard)
        && !input.idempotencyKey.startsWith('sales_reply:') && !input.salesReplyGuard
        && !input.idempotencyKey.startsWith('stock_watch:') && !input.stockWatchGuard
        && !input.idempotencyKey.startsWith('sales_market:') && !input.marketBriefId
        && !input.idempotencyKey.startsWith('quotation_review:') && !input.quotationGuard && !priorRequest?.quotationGuard
        && !input.idempotencyKey.startsWith('onboarding_question:') && !input.onboardingGuard && !priorRequest?.onboardingGuard
        && !input.idempotencyKey.startsWith('coaching_question:') && !input.coachingGuard && !priorRequest?.coachingGuard
        && !input.idempotencyKey.startsWith('staff_reply:') && !input.staffReplyGuard
        && !input.idempotencyKey.startsWith('staff_voice:') && !input.staffVoiceGuard && !priorRequest?.staffVoiceGuard
        && !input.idempotencyKey.startsWith('staff_compat_text:') && !input.staffCompatibilityGuard && !priorRequest?.staffCompatibilityGuard
        && !input.idempotencyKey.startsWith('staff_compat_voice:') && !input.staffCompatibilityVoiceGuard && !priorRequest?.staffCompatibilityVoiceGuard
        && (campaignTransport ? canRetryCampaignTransport(input,priorRequest) : !priorRequest?.campaignGuard)
        && (!campaignTransport || campaignDeliveryEvidence(existing)==='rejected')
        && existing.error_code !== 'provider_unreachable'
        && !/^http_(?:[235]\d\d|408)$/.test(existing.error_code || '')) {
      const [retry] = await pool.execute(
        `UPDATE whatsapp_message_deliveries
         SET status = 'queued', error_code = NULL, error_details = NULL, status_updated_at = NOW(),
           request_json = IF(?=1,?,request_json)
         WHERE idempotency_key = ? AND merchant_id = ? AND status = 'failed' AND provider_message_id IS NULL`,
        [campaignTransport?1:0,requestJson,input.idempotencyKey, input.merchantId]
      );
      reserved = Number((retry as any)?.affectedRows || 0) === 1;
    }
    if (!reserved) {
      if (execution && !['sent', 'delivered', 'read'].includes(existing.status)) execution.uncertainEffect = true;
      return {
        accepted: ['sent', 'delivered', 'read'].includes(existing.status),
        duplicate: true,
        status: existing.status,
        providerMessageId: existing.provider_message_id || undefined,
        errorCode: existing.error_code || (existing.status === 'queued' ? 'delivery_in_progress' : undefined),
      };
    }
  }

  const provider = getWhatsAppProvider(config.provider);
  if(input.idempotencyKey.startsWith('staff_compat_voice:')||input.staffCompatibilityVoiceGuard){
    const {canDispatchVoiceCompatibility}=await import('../../ai/staff-voice-compatibility');
    if(!await canDispatchVoiceCompatibility(input,config)){
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='staff_compat_voice_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'staff_compat_voice_suppressed'};
    }
  }
  if(input.idempotencyKey.startsWith('staff_compat_text:')||input.staffCompatibilityGuard){
    const {canDispatchStaffCompatibility}=await import('../../ai/staff-compatibility-authority');
    if(!await canDispatchStaffCompatibility(input,config)){
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='staff_compatibility_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'staff_compatibility_suppressed'};
    }
  }
  if(input.idempotencyKey.startsWith('staff_voice:')||input.staffVoiceGuard){
    const {canDispatchDashboardVoice}=await import('../../ai/staff-dashboard-voice');
    if(!await canDispatchDashboardVoice(input,config)){
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='staff_voice_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'staff_voice_suppressed'};
    }
  }
  if(input.idempotencyKey.startsWith('staff_reply:')||input.staffReplyGuard){
    const {canDispatchDashboardStaff}=await import('../../ai/staff-dashboard-reply');
    if(!await canDispatchDashboardStaff(input,config)){
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='staff_reply_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'staff_reply_suppressed'};
    }
  }
  if (execution) await execution.assertOwned();
  if (input.idempotencyKey.startsWith('onboarding_question:') || input.onboardingGuard) {
    const {canDispatchOnboardingQuestion}=await import('../../automation/onboarding-delivery');
    if(!await canDispatchOnboardingQuestion(input,config)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='onboarding_superseded',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'onboarding_superseded'};
    }
  }
  if (input.idempotencyKey.startsWith('coaching_question:') || input.coachingGuard) {
    const { canDispatchCoachingQuestion } = await import('../../ai/coaching-delivery');
    if (!await canDispatchCoachingQuestion(input, config)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='coaching_superseded',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'", [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'coaching_superseded' };
    }
  }
  if (input.idempotencyKey.startsWith('sales_market:') || input.marketBriefId) {
    const {canSendMarketBrief}=await import('../../ai/daily-market-brief');
    if (!await canSendMarketBrief(input)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='market_brief_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'market_brief_suppressed'};
    }
  }
  if (input.idempotencyKey.startsWith('stock_watch:') || input.stockWatchGuard) {
    const { canDispatchStockWatch } = await import('../../ai/stock-watch');
    if (!await canDispatchStockWatch(input)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='stock_watch_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'", [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'stock_watch_suppressed' };
    }
  }
  if (input.idempotencyKey.startsWith('appointment_reminder:') || input.appointmentReminderGuard) {
    const { canDispatchAppointmentReminder } = await import('../../appointment-reminders');
    if (!await canDispatchAppointmentReminder(input, config)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='appointment_reminder_suppressed',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'appointment_reminder_suppressed'};
    }
  }
  if (input.idempotencyKey.startsWith('booking_notice:') || input.bookingNoticeGuard) {
    const { canDispatchBookingNotice } = await import('../../booking-reschedule-notification');
    if (!await canDispatchBookingNotice(input, config)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='booking_notice_suppressed',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'booking_notice_suppressed'};
    }
  }
  if (input.idempotencyKey.startsWith('sales_offer:') || input.salesOfferGuard) {
    const { canDispatchSalesOffer } = await import('../../ai/sales-offer-delivery');
    if (!await canDispatchSalesOffer(input, config)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='sales_offer_suppressed',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId,input.idempotencyKey]);
      return { accepted:false,duplicate:false,status:'failed',errorCode:'sales_offer_suppressed' };
    }
  }
  if (/^escalation_(?:alert|relay|exhaustion):/.test(input.idempotencyKey)) {
    const { canDispatchEscalation } = await import('../../ai/escalation-relay');
    if (!await canDispatchEscalation(pool, input, config)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='escalation_suppressed',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'escalation_suppressed' };
    }
  }
  if (input.idempotencyKey.startsWith('sales_followup:')) {
    const { canDispatchSalesFollowup } = await import('../../ai/followup-send-guard');
    if (!await canDispatchSalesFollowup(pool, input)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status = 'failed', error_code = 'followup_suppressed',
        status_updated_at = NOW() WHERE idempotency_key = ? AND merchant_id = ? AND status = 'queued'`,
      [input.idempotencyKey, input.merchantId]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'followup_suppressed' };
    }
  }
  if (input.replyGuard) {
    const { canDispatchSallaCheckoutReply } = await import('../../ai/salla-checkout-agreements');
    if (!await canDispatchSallaCheckoutReply(input)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='salla_cart_superseded',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId,input.idempotencyKey]);
      return { accepted:false,duplicate:false,status:'failed',errorCode:'salla_cart_superseded' };
    }
    const { canDispatchConversationReply } = await import('../../ai/reply-reservation');
    let canDispatch = false;
    try { canDispatch = await canDispatchConversationReply(input, instance.id); }
    catch (error) {
      if (!(error instanceof ReplyMediaReviewRequired)) throw error;
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='reply_media_review_required',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued' AND provider_message_id IS NULL`, [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: error.code };
    }
    if (!canDispatch) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='conversation_superseded',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'conversation_superseded' };
    }
  }
  // Authority checks may wait on SQL locks; an expired worker must not send afterwards.
  if (execution) await execution.assertOwned();
  if (input.idempotencyKey.startsWith('sales_reply:') || input.salesReplyGuard) {
    const { canDispatchSalesReply } = await import('../../ai/sales-reply-delivery');
    if (!await canDispatchSalesReply(input, config)) {
      await pool.execute(`UPDATE whatsapp_message_deliveries SET status='failed',error_code='sales_reply_suppressed',status_updated_at=NOW()
        WHERE merchant_id=? AND idempotency_key=? AND status='queued'`, [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'sales_reply_suppressed' };
    }
  }
  if (/^salla-order(?:-v2)?:/.test(input.idempotencyKey) || input.sallaOrderGuard) {
    const { canDispatchSallaOrderNotice } = await import('../../integrations/salla-order-projection');
    if (!await canDispatchSallaOrderNotice(input)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='salla_order_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return { accepted:false,duplicate:false,status:'failed',errorCode:'salla_order_suppressed' };
    }
  }
  if (input.replyGuard || /\[BE-\d+\]/.test(input.text || '')) {
    const { canDispatchByaanEnrollmentReply } = await import('../../ai/byaan-enrollment-agreements');
    if (!await canDispatchByaanEnrollmentReply(input)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='byaan_enrollment_superseded',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'byaan_enrollment_superseded'};
    }
  }
  if (execution) await execution.assertOwned();
  if (input.replyGuard || /\[BC-\d+\]/.test(input.text || '')) {
    const { canDispatchByaanCheckoutReply } = await import('../../ai/byaan-checkout-agreements');
    if (!await canDispatchByaanCheckoutReply(input)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='byaan_checkout_superseded',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'", [input.merchantId, input.idempotencyKey]);
      return { accepted: false, duplicate: false, status: 'failed', errorCode: 'byaan_checkout_superseded' };
    }
  }
  if (execution) await execution.assertOwned();
  if (input.idempotencyKey.startsWith('quotation_review:') || input.quotationGuard) {
    const { canDispatchQuotation } = await import('../../quotation-delivery');
    if (!await canDispatchQuotation(input, config)) {
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='quotation_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'", [input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'quotation_suppressed'};
    }
  }
  const sendReserved = async (executor:Pool|PoolConnection) => {
    const result = await provider.send(config, input).catch((error: any) => ({
      accepted: false as const,
      outcome: 'unknown' as const,
      status: 'failed' as const,
      providerMessageId: undefined,
      errorCode: 'provider_unreachable',
      errorMessage: 'Provider outcome is unknown; reconcile before retrying',
    }));
    const unknown = result.outcome === 'unknown' || (result.accepted && !result.providerMessageId)
      || (!result.accepted && result.errorCode === 'provider_unreachable');
    const accepted = result.accepted && !unknown;
    const errorCode = unknown ? 'provider_unreachable' : result.errorCode;
    const status: WhatsAppDeliveryStatus = accepted ? 'sent' : unknown ? 'queued' : 'failed';
    try {
      const [persisted] = await executor.execute(
        `UPDATE whatsapp_message_deliveries
         SET provider_message_id = ?, status = ?, error_code = ?, error_details = ?, status_updated_at = NOW()
         WHERE idempotency_key = ? AND merchant_id = ? AND status = 'queued'`,
        [
          result.providerMessageId || null,
          status,
          errorCode || null,
          result.errorMessage?.replace(/[\r\n]/g, ' ').slice(0, 500) || null,
          input.idempotencyKey,
          input.merchantId,
        ]
      );
      if (Number((persisted as any)?.affectedRows || 0) !== 1) throw new WhatsAppDeliveryStateError();
    } catch (error) {
      if (execution) execution.uncertainEffect = true;
      if (error instanceof WhatsAppDeliveryStateError) throw error;
      throw new WhatsAppDeliveryStateError();
    }
    if (execution && !accepted) execution.uncertainEffect = true;
    if (input.idempotencyKey.startsWith('sales_followup:') && input.followUpGuard) {
      const { settleSalesFollowupDispatch } = await import('../../ai/followup-send-guard');
      // A settlement failure leaves the durable reservation counted; never free an uncertain slot.
      await settleSalesFollowupDispatch(pool, input.merchantId, input.followUpGuard.id,
        accepted ? 'accepted' : !unknown && result.outcome === 'rejected' ? 'rejected' : 'unknown')
        .catch(() => console.warn('[FollowUp] Dispatch reservation retained for reconciliation'));
    }
    return {
      accepted,
      duplicate: false,
      status,
      providerMessageId: result.providerMessageId,
      errorCode,
    };
  };
  if(crmReplyTransport){
    let enteredProvider=false;
    try{const {withCrmReplyAuthority}=await import('../../integrations/byaan-crm-reply');
      return await withCrmReplyAuthority(input,config,async tx=>{enteredProvider=true;return sendReserved(tx);});}
    catch{if(enteredProvider)throw new WhatsAppDeliveryStateError();
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='crm_reply_suppressed',status_updated_at=UTC_TIMESTAMP() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'crm_reply_suppressed'};}
  }
  if(orderNoticeTransport){
    let enteredProvider=false;
    try{const {withOrderNoticeTransportAuthority}=await import('../../order-notification-dispatch');return await withOrderNoticeTransportAuthority(input,config,instance.id,async tx=>{enteredProvider=true;return sendReserved(tx);});}
    catch{if(enteredProvider)throw new WhatsAppDeliveryStateError();await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='order_notice_authority_suppressed',status_updated_at=UTC_TIMESTAMP() WHERE merchant_id=? AND idempotency_key=? AND status='queued' AND provider_message_id IS NULL AND JSON_UNQUOTE(JSON_EXTRACT(request_json,'$.orderNoticeGuard.claimToken'))=?",[input.merchantId,input.idempotencyKey,input.orderNoticeGuard!.claimToken]);return {accepted:false,duplicate:false,status:'failed',errorCode:'order_notice_authority_suppressed'};}
  }
  if(promotionTransport){
    let enteredProvider=false;
    try{const {withPromotionBannerAuthority}=await import('../../promotion-banner-transport');return await withPromotionBannerAuthority(input,config,instance.id,async tx=>{enteredProvider=true;return sendReserved(tx);});}
    catch{if(enteredProvider)throw new WhatsAppDeliveryStateError();await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='promotion_banner_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);return {accepted:false,duplicate:false,status:'failed',errorCode:'promotion_banner_suppressed'};}
  }
  if(cartReminderTransport){
    let enteredProvider=false;
    try{const {withCartReminderAuthority}=await import('../../abandoned-cart-reminder-transport');return await withCartReminderAuthority(input,config,instance.id,async tx=>{enteredProvider=true;return sendReserved(tx);});}
    catch{if(enteredProvider)throw new WhatsAppDeliveryStateError();await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='cart_reminder_authority_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);return {accepted:false,duplicate:false,status:'failed',errorCode:'cart_reminder_authority_suppressed'};}
  }
  if(calendlyTransport){
    let enteredProvider=false;
    try{const {withCalendlyNotificationAuthority}=await import('../../integrations/calendly-notification');return await withCalendlyNotificationAuthority(input,config,instance.id,async tx=>{enteredProvider=true;return sendReserved(tx);});}
    catch{if(enteredProvider)throw new WhatsAppDeliveryStateError();await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='calendly_authority_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);return {accepted:false,duplicate:false,status:'failed',errorCode:'calendly_authority_suppressed'};}
  }
  if (wooOrderTransport) {
    let enteredProvider=false;
    try{
      const {withWooOrderNotificationAuthority}=await import('../../integrations/woocommerce-order-notification');
      return await withWooOrderNotificationAuthority(input,config,instance.id,async connection=>{enteredProvider=true;return sendReserved(connection);});
    }catch(error){
      if(enteredProvider)throw new WhatsAppDeliveryStateError();
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='woo_order_authority_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'woo_order_authority_suppressed'};
    }
  }
  if (campaignTransport) {
    let enteredProvider=false;
    try {
      const outcome=await withCampaignTransportAuthority(input,config,instance.id,async connection=>{
        enteredProvider=true;return sendReserved(connection);
      });
      if(outcome.allowed)return outcome.result;
      await pool.execute("UPDATE whatsapp_message_deliveries SET status='failed',error_code='campaign_authority_suppressed',status_updated_at=NOW() WHERE merchant_id=? AND idempotency_key=? AND status='queued'",[input.merchantId,input.idempotencyKey]);
      return {accepted:false,duplicate:false,status:'failed',errorCode:'campaign_authority_suppressed'};
    } catch(error) {
      if(enteredProvider)throw new WhatsAppDeliveryStateError();
      throw error;
    }
  }
  return sendReserved(pool);
}

export async function updateWhatsAppDeliveryStatus(input: {
  provider: WhatsAppProviderKind;
  providerAccount: string;
  providerMessageId: string;
  status: Extract<WhatsAppDeliveryStatus, 'sent' | 'delivered' | 'read' | 'failed'>;
  errorCode?: string;
}): Promise<'updated' | 'ignored' | 'not_found'> {
  if (!input.providerAccount || input.providerAccount.length > 100) throw new Error('Missing delivery account');
  await ensureChannelSchema();
  const pool = await getPool();
  if (!pool) throw new Error('Database unavailable');
  const [rows] = await pool.execute(
    `SELECT d.id, d.status, d.merchant_id, d.message_id FROM whatsapp_message_deliveries d
     JOIN whatsapp_instances i ON i.id = d.instance_id AND i.merchant_id = d.merchant_id
     WHERE d.provider = ? AND d.provider_message_id = ? AND d.direction = 'outgoing'
       AND i.provider = d.provider AND i.instance_id = ? LIMIT 2`,
    [input.provider, input.providerMessageId, input.providerAccount]
  );
  if ((rows as any[]).length !== 1) return 'not_found';
  const existing = (rows as any[])?.[0];
  if (!existing) return 'not_found';
  const currentStatus = existing.status as WhatsAppDeliveryStatus;
  if (
    currentStatus === 'failed'
    || (input.status === 'failed' && ['delivered', 'read'].includes(currentStatus))
    || (input.status !== 'failed' && STATUS_RANK[input.status] < STATUS_RANK[currentStatus])
  ) return 'ignored';
  const [result] = await pool.execute(
    `UPDATE whatsapp_message_deliveries
     SET status = ?, error_code = ?, status_updated_at = NOW()
     WHERE id = ? AND status = ?`,
    [input.status, input.errorCode?.slice(0, 100) || null, existing.id, currentStatus]
  );
  const updated = (result as any)?.affectedRows === 1;
  if (updated && existing.merchant_id && existing.message_id) {
    try {
      const [msgRows] = await pool.execute(
        'SELECT conversationId FROM messages WHERE id = ? LIMIT 1',
        [existing.message_id],
      );
      const conversationId = Number((msgRows as any[])?.[0]?.conversationId || 0);
      if (conversationId > 0) {
        const crmState = input.status === 'sent' ? 'accepted' : input.status;
        const { emitCrmMessageDeliveryChanged } = await import('../../integrations/byaan-crm-bridge');
        await emitCrmMessageDeliveryChanged(Number(existing.merchant_id), conversationId, Number(existing.message_id), crmState);
      }
    } catch {
      // Non-fatal: CRM telemetry never blocks WhatsApp delivery state updates.
    }
  }
  return updated ? 'updated' : 'ignored';
}

export async function recordInboundWhatsAppReceipt(input: {
  merchantId: number;
  instanceRecordId: number;
  provider: WhatsAppProviderKind;
  providerMessageId: string;
}): Promise<'recorded' | 'duplicate'> {
  await ensureChannelSchema();
  const pool = await getPool();
  if (!pool) throw new Error('Database unavailable');
  try {
    await pool.execute(
      `INSERT INTO whatsapp_message_deliveries
        (merchant_id, instance_id, provider, provider_message_id, idempotency_key, direction, status)
       VALUES (?, ?, ?, ?, ?, 'incoming', 'received')`,
      [input.merchantId, input.instanceRecordId, input.provider, input.providerMessageId,
        whatsAppEventEffectKey(input.merchantId, String(input.instanceRecordId), input.providerMessageId, `inbound:${input.provider}`)]
    );
    return 'recorded';
  } catch (error: any) {
    if (error?.code === 'ER_DUP_ENTRY') return 'duplicate';
    throw error;
  }
}
