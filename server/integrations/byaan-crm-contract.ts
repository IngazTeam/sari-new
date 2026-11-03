import { z } from 'zod';
import { buildByaanCanonicalRequest, normalizeByaanTenantDomain, signByaanRequest } from './byaan-security';

// Independent of subscription webhooks. This module has no database, environment or network side effects.
export const BYAAN_CRM_VERSION = 'sari-crm/1' as const;
export const BYAAN_CRM_EVENT_PATH = '/api/sari/crm/events' as const;
const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:@\/-]+$/);
const instant = z.string().datetime({ offset: true });
const evidence = z.array(z.object({ message_id: id, excerpt: z.string().trim().min(1).max(500) }).strict()).min(1).max(5);
const base = {
  schema_version: z.literal(BYAAN_CRM_VERSION), event_id: z.string().uuid(), delivery_id: z.string().uuid(),
  binding_version: z.string().uuid(), merchant_id: z.string().regex(/^[1-9][0-9]{0,9}$/),
  conversation_id: id, sequence: z.number().int().min(1).max(2147483647), occurred_at: instant,
};
const event = <T extends string, S extends z.ZodRawShape>(type: T, data: S) =>
  z.object({ ...base, type: z.literal(type), data: z.object(data).strict() }).strict();
export const byaanCrmEventSchema = z.discriminatedUnion('type', [
  event('message.recorded', {
    message_id: id, channel: z.enum(['email', 'whatsapp']), direction: z.enum(['inbound', 'outbound']),
    purpose: z.enum(['sales', 'service', 'authentication']), participant_type: z.enum(['individual', 'group']),
    text: z.string().max(10000).refine(value => value.trim().length > 0),
    subject: z.string().max(255).nullable().optional(), provider_account_id: z.string().max(160).nullable().optional(),
    provider_message_id: z.string().max(160).nullable().optional(),
    customer: z.object({ name: z.string().max(255).nullable().optional(), email: z.string().email().max(255).nullable().optional(),
      phone: z.string().regex(/^\+[1-9][0-9]{7,14}$/).nullable().optional() }).strict().optional(),
  }),
  event('message.delivery_changed', { message_id: id, state: z.enum(['accepted', 'delivered', 'read', 'failed']) }),
  event('understanding.ready', {
    analysis_id: id, message_id: id,
    intent: z.enum(['declined', 'browsing', 'inquiring', 'comparing', 'hesitating', 'objecting', 'ready_to_buy', 'returning', 'post_purchase', 'unknown']),
    next_step: z.enum(['answer', 'qualify', 'compare', 'address_objection', 'review_offer', 'respect_decline', 'resolve_issue', 'handoff']),
    summary: z.string().trim().min(1).max(700), conditional: z.boolean(), ambiguous: z.boolean(),
    confidence: z.number().finite().min(0).max(1), goal_key: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(), checkout_reference: z.string().uuid().nullable().optional(), evidence,
  }),
  event('conversation.ownership_changed', { owner: z.enum(['human', 'sari']),
    ownership_version: z.number().int().min(1).max(2147483647), command_id: z.string().uuid().nullable().optional() }),
  event('followup.changed', { followup_id: id, state: z.enum(['scheduled', 'deferred', 'cancelled', 'completed']), due_at: instant.nullable(), message_id: id,delivery_outcome:z.enum(['accepted','rejected','unknown']).optional() }),
  event('consent.changed', { state: z.enum(['revoked', 'granted']), channel: z.enum(['email', 'whatsapp', 'all']), evidence: evidence.optional(), receipt_id: z.string().regex(/^[1-9][0-9]{0,18}$/).optional() }),
  event('conversation.redacted', { reason: z.enum(['erased', 'retention_expired']) }),
]);
export type ByaanCrmEvent = z.infer<typeof byaanCrmEventSchema>;

/** Serialize once and sign those exact bytes. No sender can override method, path or signature version. */
export function buildByaanCrmRequest(input: { event: unknown; tenantDomain: string; secret: string; timestamp: string }) {
  const parsed = byaanCrmEventSchema.safeParse(input.event);
  // Do not include validator diagnostics or message contents in errors/logs.
  if (!parsed.success) throw new Error('byaan_crm_invalid_event');
  const value = parsed.data;
  if (value.type === 'consent.changed' && !value.data.evidence && !(value.data.state === 'revoked' && value.data.receipt_id)) throw new Error('byaan_crm_invalid_consent');
  if (value.type === 'message.recorded' && (value.data.purpose === 'authentication' || value.data.participant_type === 'group')) {
    throw new Error('byaan_crm_excluded_message');
  }
  if (input.secret.length < 32 || !/^[1-9][0-9]{9,10}$/.test(input.timestamp)) throw new Error('byaan_crm_invalid_signing_context');
  const tenantDomain = normalizeByaanTenantDomain(input.tenantDomain);
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > 65536) throw new Error('byaan_crm_envelope_too_large');
  const canonical = buildByaanCanonicalRequest({ timestamp: input.timestamp, deliveryId: value.delivery_id,
    method: 'POST', path: BYAAN_CRM_EVENT_PATH, tenantDomain, rawBody: body, version: '2' });
  return { url: `https://${tenantDomain}${BYAAN_CRM_EVENT_PATH}`, method: 'POST' as const, body,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Tenant-Domain': tenantDomain,
      'X-Sari-Timestamp': input.timestamp, 'X-Sari-Delivery-Id': value.delivery_id,
      'X-Sari-Signature-Version': '2', 'X-Sari-Signature': signByaanRequest(canonical, input.secret) } };
}

const receipt = z.object({ accepted: z.literal(true), event_id: z.string().uuid(),
  state: z.enum(['pending', 'applied', 'ignored', 'needs_review', 'conflict']),
  reason: z.string().max(160).nullable(), applied: z.boolean() }).strict();

/** A durable receipt is not approval, consent, a sale, or proof of payment. */
export function parseByaanCrmReceipt(value: unknown, eventId: string) {
  const parsed = receipt.safeParse(value);
  if (!parsed.success || parsed.data.event_id.toLowerCase() !== eventId.toLowerCase()
    || parsed.data.applied !== (parsed.data.state === 'applied')) throw new Error('byaan_crm_invalid_receipt');
  return parsed.data;
}
