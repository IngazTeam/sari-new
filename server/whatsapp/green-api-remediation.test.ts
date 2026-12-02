import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  getPool: vi.fn(),
  poolExecute: vi.fn(),
  getWhatsAppInstanceById: vi.fn(),
  acceptWhatsAppEvent: vi.fn(),
  recordInboundWhatsAppReceipt: vi.fn(),
  updateWhatsAppDeliveryStatus: vi.fn(),
  storagePut: vi.fn(),
  importConversationHistory: vi.fn(),
  axiosGet: vi.fn(),
}));

vi.mock('../db', () => ({
  getPool: mocks.getPool,
  getWhatsAppInstanceById: mocks.getWhatsAppInstanceById,
}));
vi.mock('../messaging/ingress', () => ({
  acceptWhatsAppEvent: mocks.acceptWhatsAppEvent,
}));
vi.mock('../channels/whatsapp/service', () => ({
  recordInboundWhatsAppReceipt: mocks.recordInboundWhatsAppReceipt,
  updateWhatsAppDeliveryStatus: mocks.updateWhatsAppDeliveryStatus,
}));
vi.mock('../storage', () => ({
  storagePut: mocks.storagePut,
}));
vi.mock('../conversation-import', () => ({
  importConversationHistory: mocks.importConversationHistory,
}));
vi.mock('axios', () => ({
  default: { get: mocks.axiosGet },
}));

import {
  buildGreenApiWebhookSettings,
  getGreenApiPacingStatePersistent,
  isGreenApiYellowCardBlockedPersistent,
  recordGreenApiCampaignSendPersistent,
  resetGreenApiSafetyStateForTests,
} from './green-api-safety';
import { syncGreenAPIData } from '../data-sync/green-api-sync';
import { handleMetaCloudWebhook } from '../webhooks/meta-cloud';

describe('Green API remediation (Phase 1 + Phase 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetGreenApiSafetyStateForTests();
    mocks.getPool.mockResolvedValue({ execute: mocks.poolExecute });
    mocks.poolExecute.mockResolvedValue([[]]);
    mocks.acceptWhatsAppEvent.mockResolvedValue({ success: true });
    mocks.recordInboundWhatsAppReceipt.mockResolvedValue(undefined);
    mocks.updateWhatsAppDeliveryStatus.mockResolvedValue(undefined);
    mocks.storagePut.mockResolvedValue({ url: 'https://cdn.example.com/whatsapp/meta-inbound/1/m1.jpg', key: 'k' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetGreenApiSafetyStateForTests();
  });

  it('sets Green API webhook delaySendMessagesMilliseconds to documented minimum 500ms', () => {
    const settings = buildGreenApiWebhookSettings({
      webhookUrl: 'https://sary.live/api/webhooks/greenapi',
      webhookUrlToken: 'Bearer tok',
    });
    expect(settings.delaySendMessagesMilliseconds).toBe(500);
  });

  it('hydrates yellow card state from DB when cold and fails open on DB error', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString().slice(0, 23).replace('T', ' ');
    mocks.poolExecute.mockResolvedValueOnce([[
      { yellow_card_blocked_until: future, yellow_card_reason: 'green_api_yellow_card', merchant_id: 7 },
    ]]);

    await expect(isGreenApiYellowCardBlockedPersistent('inst-yc-1')).resolves.toBe(true);
    // Second call hits hydrated in-memory cache without another DB query
    await expect(isGreenApiYellowCardBlockedPersistent('inst-yc-1')).resolves.toBe(true);
    expect(mocks.poolExecute).toHaveBeenCalledTimes(1);

    mocks.poolExecute.mockRejectedValueOnce(new Error('column missing'));
    await expect(isGreenApiYellowCardBlockedPersistent('inst-yc-missing')).resolves.toBe(false);
  });

  it('reads and atomically persists Green API campaign pacing in DB', async () => {
    const now = new Date('2026-07-15T10:00:00.000Z');
    const nextAllowed = new Date(now.getTime() + 12_000).toISOString().slice(0, 23).replace('T', ' ');
    mocks.poolExecute.mockResolvedValueOnce([[
      { campaign_daily_day: '2026-07-15', campaign_daily_count: 14, campaign_next_allowed_at: nextAllowed },
    ]]);

    const state = await getGreenApiPacingStatePersistent('inst-pace-1', now);
    expect(state.dailyCount).toBe(14);
    expect(state.nextAllowedAt).toBe(now.getTime() + 12_000);

    mocks.poolExecute.mockResolvedValueOnce([{ affectedRows: 1 }]);
    const updated = await recordGreenApiCampaignSendPersistent('inst-pace-1', 15_000, now);
    expect(updated.dailyCount).toBe(15);
    expect(updated.nextAllowedAt).toBe(now.getTime() + 15_000);
    expect(String(mocks.poolExecute.mock.calls[1][0])).toContain('UPDATE whatsapp_instances');
  });

  it('delegates syncGreenAPIData to canonical importConversationHistory', async () => {
    mocks.importConversationHistory.mockResolvedValueOnce({
      success: true,
      chatsImported: 4,
      messagesImported: 27,
      totalChats: 4,
      errors: undefined,
    });

    const res = await syncGreenAPIData(42, '1234', 'tok');
    expect(mocks.importConversationHistory).toHaveBeenCalledWith(42);
    expect(res).toMatchObject({
      merchantId: '42',
      status: 'completed',
      chatsProcessed: 4,
      messagesProcessed: 27,
      errors: [],
    });
  });

  it('meta-cloud skips duplicate media uploads, uses instance.phoneNumber for wid, and isolates batch failures', async () => {
    vi.stubEnv('META_APP_SECRET', 'meta-secret');
    mocks.getWhatsAppInstanceById.mockResolvedValue({
      id: 11,
      merchantId: 9,
      provider: 'meta_cloud',
      phoneNumberId: '99887766',
      phoneNumber: '+966501112233',
      token: 'meta-token',
      status: 'active',
    });

    // 1st message: already queued in whatsapp_inbound_jobs (media should NOT be fetched)
    // 2nd message: fails ingress
    // 3rd message: succeeds with image caption & proper wid
    mocks.poolExecute.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('FROM whatsapp_instances')) {
        return [[{ id: 11, merchant_id: 9, instance_id: 'meta-1', phone_number_id: '99887766', status: 'active' }]];
      }
      if (sql.includes('FROM whatsapp_inbound_jobs')) {
        return params[0] && mocks.poolExecute.mock.calls.filter(c => String(c[0]).includes('FROM whatsapp_inbound_jobs')).length === 1
          ? [[{ id: 500 }]]
          : [[]];
      }
      return [[]];
    });

    mocks.axiosGet
      .mockResolvedValueOnce({ status: 200, data: { url: 'https://lookaside.fbcdn.net/media', mime_type: 'image/jpeg' } })
      .mockResolvedValueOnce({ status: 200, data: Buffer.from('img-bytes'), headers: { 'content-type': 'image/jpeg' } });

    mocks.acceptWhatsAppEvent
      .mockResolvedValueOnce({ success: false }) // msg 2 fails
      .mockResolvedValueOnce({ success: true }); // msg 3 succeeds

    const body = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: '99887766' },
            contacts: [{ wa_id: '966500000003', profile: { name: 'Sara' } }],
            messages: [
              { id: 'wamid.dup', from: '966500000001', type: 'image', image: { id: '1234567890' } },
              { id: 'wamid.fail', from: '966500000002', type: 'text', text: { body: 'hello' } },
              { id: 'wamid.ok', from: '966500000003', type: 'image', image: { id: '9876543210', caption: 'صورة المنتج' } },
            ],
          },
        }],
      }],
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const sig = 'sha256=' + createHmac('sha256', 'meta-secret').update(rawBody).digest('hex');

    const statusFn = vi.fn();
    const jsonFn = vi.fn();
    const res: any = { status: statusFn.mockImplementation(() => ({ json: jsonFn })) };
    const req: any = {
      rawBody,
      body,
      headers: { 'x-hub-signature-256': sig },
    };

    await handleMetaCloudWebhook(req, res);

    // Media fetched only ONCE (for wamid.ok, NOT for wamid.dup)
    expect(mocks.storagePut).toHaveBeenCalledTimes(1);
    // Both wamid.fail and wamid.ok reached acceptWhatsAppEvent (failure on wamid.fail did not abort wamid.ok)
    expect(mocks.acceptWhatsAppEvent).toHaveBeenCalledTimes(2);
    expect(mocks.acceptWhatsAppEvent.mock.calls[1][0]).toMatchObject({
      idMessage: 'wamid.ok',
      instanceData: { idInstance: '99887766', wid: '966501112233@c.us' },
      messageData: {
        typeMessage: 'imageMessage',
        caption: 'صورة المنتج',
      },
    });
    expect(mocks.recordInboundWhatsAppReceipt).toHaveBeenCalledTimes(1);
    expect(statusFn).toHaveBeenCalledWith(503);
  });
});
