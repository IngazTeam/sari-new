import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { conversationUnderstandingSchema } from '../ai/conversation-understanding-context';
import { buildByaanCrmRequest, byaanCrmEventSchema, parseByaanCrmReceipt } from './byaan-crm-contract';
import { verifyByaanSignedRequest } from './byaan-security';

const secret = 'synthetic-local-conversation-signing-material';
const timestamp = '1793700000';
function event(type = 'message.recorded', data: Record<string, unknown> = {
  message_id: 'message_1', channel: 'whatsapp', direction: 'inbound', purpose: 'sales', participant_type: 'individual', text: 'أريد معلومات الدورة. دفعت بالفعل.',
}) {
  return { schema_version: 'sari-crm/1', event_id: randomUUID(), delivery_id: randomUUID(), binding_version: randomUUID(),
    merchant_id: '723', conversation_id: 'conversation_1', sequence: 1, occurred_at: '2026-11-03T12:00:00+03:00', type, data };
}
const build = (value: unknown) => buildByaanCrmRequest({ event: value, tenantDomain: 'academy.example.com', secret, timestamp });
describe('independent Byaan CRM wire contract', () => {
  it('signs the actual Arabic bytes with the v2 method, path and tenant binding', () => {
    const value = event(); const request = build(value);
    expect(request.url).toBe('https://academy.example.com/api/sari/crm/events');
    expect(JSON.parse(request.body.toString('utf8')).data.text).toBe(value.data.text);
    const verify = (overrides = {}) => verifyByaanSignedRequest({ method: 'POST', path: '/api/sari/crm/events', tenantDomain: 'academy.example.com',
      rawBody: request.body, secret, nowSeconds: Number(timestamp), headers: { timestamp, deliveryId: value.delivery_id,
        signature: request.headers['X-Sari-Signature'], version: request.headers['X-Sari-Signature-Version'] }, ...overrides });
    expect(verify().ok).toBe(true);
    for (const changed of [{ method: 'GET' }, { path: '/api/sari/webhook' }, { tenantDomain: 'other.example.com' },
      { rawBody: Buffer.concat([request.body, Buffer.from(' ')]) }, { nowSeconds: Number(timestamp) + 301 }]) expect(verify(changed).ok).toBe(false);
  });
  it.each(['authentication', 'group'])('does not publish excluded %s contents', kind => {
    const value = event(); value.data[kind === 'group' ? 'participant_type' : 'purpose'] = kind;
    expect(() => build(value)).toThrow('byaan_crm_excluded_message');
  });
  it.each([
    ['schema_version', 'sari-crm/2'], ['type', 'subscription.activated'], ['sequence', '1'], ['sequence', 0], ['sequence', 2147483648],
    ['occurred_at', '2026-11-03 12:00:00'], ['occurred_at', '2026-02-30T12:00:00Z'], ['tenant_id', 'other-tenant'], ['merchant_id', '0'],
  ])('rejects malformed envelope %s=%s without echoing data', (field, invalid) => {
    expect(() => build({ ...event(), [field]: invalid })).toThrow('byaan_crm_invalid_event');
  });
  it.each([
    ['payment_status', 'paid'], ['contact_id', 5], ['text', ' '], ['text', 'x'.repeat(10001)], ['channel', 'sms'],
    ['attachment_url', 'https://attacker.invalid/private'], ['customer', { phone: '0551111111' }],
    ['customer', { email: 'invalid' }], ['customer', { contact_id: 5 }],
  ])('rejects unsupported message field %s', (field, invalid) => {
    const value = event(); value.data[field] = invalid;
    expect(() => build(value)).toThrow('byaan_crm_invalid_event');
  });
  it('shares intent and next-step vocabularies with actual stored Sari understanding', () => {
    const base = { analysis_id: 'analysis_1', message_id: 'message_1', intent: 'inquiring', next_step: 'answer',
      summary: 'Requested details', confidence: 0.8, conditional: false, ambiguous: false,
      evidence: [{ message_id: 'message_1', excerpt: 'أريد معلومات الدورة.' }] };
    for (const intent of conversationUnderstandingSchema.shape.intent.options) expect(byaanCrmEventSchema.safeParse(event('understanding.ready', { ...base, intent })).success).toBe(true);
    for (const next_step of conversationUnderstandingSchema.shape.nextStep.options) expect(byaanCrmEventSchema.safeParse(event('understanding.ready', { ...base, next_step })).success).toBe(true);
    for (const invalid of [{ intent: 'paid' }, { conditional: 'false' }, { confidence: 80 }, { evidence: [] }, { payment_id: 1 }]) {
      expect(() => build(event('understanding.ready', { ...base, ...invalid }))).toThrow('byaan_crm_invalid_event');
    }
  });
  it.each([
    ['message.delivery_changed', { message_id: 'message_1', state: 'read' }],
    ['conversation.ownership_changed', { owner: 'human', ownership_version: 1 }],
    ['followup.changed', { followup_id: 'followup_1', state: 'scheduled', due_at: '2026-11-04T10:00:00Z', message_id: 'message_1' }],
    ['consent.changed', { state: 'revoked', channel: 'all', evidence: [{ message_id: 'message_1', excerpt: 'Stop' }] }],
    ['conversation.redacted', { reason: 'erased' }],
  ])('serializes the bounded %s event', (type, data) => expect(build(event(type, data)).body.length).toBeLessThanOrEqual(65536));
  it('accepts a durable pending receipt without claiming it was applied', () => {
    const id = randomUUID(); const value = { accepted: true, event_id: id, state: 'pending', reason: null, applied: false };
    expect(parseByaanCrmReceipt(value, id).applied).toBe(false);
    for (const invalid of [{ event_id: randomUUID() }, { accepted: false }, { state: 'paid' }, { applied: true }, { payment_id: 12 }]) {
      expect(() => parseByaanCrmReceipt({ ...value, ...invalid }, id)).toThrow('byaan_crm_invalid_receipt');
    }
  });
});
