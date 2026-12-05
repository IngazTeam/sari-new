export type WhatsAppProviderKind = 'green_api' | 'meta_cloud' | 'mock';
export type WhatsAppMessageKind = 'text' | 'image' | 'audio' | 'document' | 'template';
export type WhatsAppDeliveryStatus = 'received' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed';

export type WhatsAppProviderConfig = {
  provider: WhatsAppProviderKind;
  instanceId: string;
  token: string;
  apiUrl?: string | null;
  phoneNumberId?: string | null;
  providerAccountId?: string | null;
};
export type WhatsAppSendRequest = {
  to: string;
  kind: WhatsAppMessageKind;
  text?: string;
  mediaUrl?: string;
  fileName?: string;
  quotedMessageId?: string;
  template?: {
    name: string;
    languageCode: string;
    components?: unknown[];
  };
};

export type WhatsAppProviderResult = {
  accepted: boolean;
  /** Transport failure/ambiguous response is not an explicit provider rejection. */
  outcome?: 'accepted' | 'rejected' | 'unknown';
  providerMessageId?: string;
  status: 'sent' | 'failed';
  errorCode?: string;
  errorMessage?: string;
};

export type WhatsAppProviderCapabilities = {
  supportsGroups: boolean;
  supportsTyping: boolean;
  supportsReadReceipts: boolean;
  supportsQuotedReplies: boolean;
  supportsQrPairing: boolean;
  supportsPhonePairingCode: boolean;
  requiresTemplatesOutside24h: boolean;
};

export interface WhatsAppProvider {
  readonly kind: WhatsAppProviderKind;
  readonly capabilities: WhatsAppProviderCapabilities;
  send(config: WhatsAppProviderConfig, request: WhatsAppSendRequest): Promise<WhatsAppProviderResult>;
  health(config: WhatsAppProviderConfig): Promise<{ healthy: boolean; detail?: string }>;
  sendTyping?(
    config: WhatsAppProviderConfig,
    to: string,
    options?: { typingTimeMs?: number; typingType?: 'text' | 'recording'; messageId?: string }
  ): Promise<void>;
  markRead?(config: WhatsAppProviderConfig, to: string, messageId?: string): Promise<void>;
}

export type SendMerchantWhatsAppInput = WhatsAppSendRequest & {
  merchantId: number;
  idempotencyKey: string;
  messageId?: number;
  instanceRecordId?: number;
  // Retries only rows whose provider call finished with an explicit failure.
  // A still-queued row is never resent because its provider outcome is unknown.
  retryFailed?: boolean;
  /** Server-owned claim required for sales_followup transport keys. */
  promotionGuard?: import('../../promotion-banner-transport').PromotionBannerGuard;
  campaignGuard?: import('../../campaign-transport').CampaignTransportGuard;
  followUpGuard?: { id: number; token: string };
  stockWatchGuard?: { id: number; source: number };
  marketBriefId?: number;
  replyGuard?: import('../../ai/conversation-handoff').ConversationReplyGuard;
  escalationGuard?: import('../../ai/escalation-relay').EscalationTransportGuard;
  salesOfferGuard?: import('../../ai/sales-offer-delivery').SalesOfferTransportGuard;
  salesReplyGuard?: import('../../ai/sales-reply-delivery').SalesReplyTransportGuard;
  quotationGuard?: import('../../../shared/quotation-delivery').QuotationDeliveryGuard;
  onboardingGuard?: { version:number };
  coachingGuard?: { questionId: number };
  staffReplyGuard?: { id:number; basisDigest:string };
  crmReplyGuard?: { id:number; digest:string };
  staffVoiceGuard?: { id:number; basisDigest:string };
  staffCompatibilityGuard?: { id:number; basisDigest:string };
  staffCompatibilityVoiceGuard?: { id:number; basisDigest:string };
  appointmentReminderGuard?: import('../../appointment-reminders').AppointmentReminderGuard;
  bookingNoticeGuard?: import('../../booking-reschedule-notification').BookingNoticeGuard;
  sallaOrderGuard?: import('../../integrations/salla-order-projection').SallaOrderNoticeGuard;
  calendlyGuard?: import('../../integrations/calendly-notification').CalendlyNotificationGuard;
  cartReminderGuard?: import('../../abandoned-cart-reminder-transport').CartReminderGuard;
  wooOrderGuard?: import('../../integrations/woocommerce-order-notification').WooOrderNotificationGuard;
  orderNoticeGuard?: import('../../order-notification-dispatch').OrderNoticeTransportGuard;
};
