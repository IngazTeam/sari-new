import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildGreenApiWebhookSettings,
  checkGreenApiWhatsAppExists,
  clearGreenApiYellowCardBreaker,
  computeGreenApiCampaignDelayMs,
  getGreenApiDailySendCount,
  getGreenApiDailyWarmupCap,
  getGreenApiNextAllowedAt,
  GREEN_API_MAX_CAMPAIGN_DELAY_MS,
  GREEN_API_MIN_CAMPAIGN_DELAY_MS,
  isGreenApiYellowCardBlocked,
  recordGreenApiCampaignSend,
  resetGreenApiSafetyStateForTests,
  resolveGreenApiBaseUrl,
  triggerGreenApiYellowCardBreaker,
} from './green-api-safety';

describe('Green API safety shields', () => {
  const fetcher = vi.fn();

  beforeEach(() => {
    resetGreenApiSafetyStateForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.stubGlobal('fetch', fetcher);
    fetcher.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetGreenApiSafetyStateForTests();
  });

  it('computes campaign delay strictly within [8000, 25000] ms', () => {
    expect(GREEN_API_MIN_CAMPAIGN_DELAY_MS).toBe(8_000);
    expect(GREEN_API_MAX_CAMPAIGN_DELAY_MS).toBe(25_000);
    expect(computeGreenApiCampaignDelayMs(() => 0)).toBe(8_000);
    expect(computeGreenApiCampaignDelayMs(() => 1)).toBe(25_000);
    expect(computeGreenApiCampaignDelayMs(() => -5)).toBe(8_000);
    expect(computeGreenApiCampaignDelayMs(() => 5)).toBe(25_000);
    expect(computeGreenApiCampaignDelayMs(() => Number.NaN)).toBe(8_000);

    for (let i = 0; i <= 10; i++) {
      const delay = computeGreenApiCampaignDelayMs(() => i / 10);
      expect(delay).toBeGreaterThanOrEqual(8_000);
      expect(delay).toBeLessThanOrEqual(25_000);
    }
  });

  it('enforces daily warm-up cap tiers and environment overrides', () => {
    const now = new Date('2026-06-30T12:00:00.000Z');
    const twoDaysAgo = new Date('2026-06-28T12:00:00.000Z');
    const tenDaysAgo = new Date('2026-06-20T12:00:00.000Z');
    const fortyDaysAgo = new Date('2026-05-21T12:00:00.000Z');

    expect(getGreenApiDailyWarmupCap(null, now)).toBe(50);
    expect(getGreenApiDailyWarmupCap('invalid-date', now)).toBe(50);
    expect(getGreenApiDailyWarmupCap(twoDaysAgo, now)).toBe(50);
    expect(getGreenApiDailyWarmupCap(tenDaysAgo, now)).toBe(150);
    expect(getGreenApiDailyWarmupCap(fortyDaysAgo, now)).toBe(300);

    vi.stubEnv('SARI_GREEN_API_WARMUP_NEW', '20');
    vi.stubEnv('SARI_GREEN_API_WARMUP_MID', '80');
    vi.stubEnv('SARI_GREEN_API_WARMUP_MATURE', '200');
    expect(getGreenApiDailyWarmupCap(twoDaysAgo, now)).toBe(20);
    expect(getGreenApiDailyWarmupCap(tenDaysAgo, now)).toBe(80);
    expect(getGreenApiDailyWarmupCap(fortyDaysAgo, now)).toBe(200);
  });

  it('tracks per-instance pacing and daily send counts', () => {
    const t0 = new Date('2026-06-30T10:00:00.000Z');
    expect(getGreenApiNextAllowedAt('inst-1')).toBe(0);
    expect(getGreenApiDailySendCount('inst-1', t0)).toBe(0);

    const first = recordGreenApiCampaignSend('inst-1', t0, () => 0.5);
    expect(first.dailyCount).toBe(1);
    expect(first.nextAllowedAt).toBe(t0.getTime() + 16_500);
    expect(getGreenApiNextAllowedAt('inst-1')).toBe(first.nextAllowedAt);
    expect(getGreenApiDailySendCount('inst-1', t0)).toBe(1);

    const nextDay = new Date('2026-07-01T00:00:01.000Z');
    expect(getGreenApiDailySendCount('inst-1', nextDay)).toBe(0);
    const second = recordGreenApiCampaignSend('inst-1', nextDay, () => 0);
    expect(second.dailyCount).toBe(1);
  });

  it('trips, checks, expires, and clears the yellowCard circuit breaker', async () => {
    expect(isGreenApiYellowCardBlocked('7105123456')).toBe(false);

    const { blockedUntil } = await triggerGreenApiYellowCardBreaker('7105123456');
    expect(blockedUntil).toBeGreaterThan(Date.now());
    expect(isGreenApiYellowCardBlocked('7105123456')).toBe(true);
    expect(isGreenApiYellowCardBlocked('7105123456', blockedUntil + 1)).toBe(false);

    await triggerGreenApiYellowCardBreaker('7105123456');
    expect(isGreenApiYellowCardBlocked('7105123456')).toBe(true);
    clearGreenApiYellowCardBreaker('7105123456');
    expect(isGreenApiYellowCardBlocked('7105123456')).toBe(false);
  });

  it('checks WhatsApp existence with 24h caching and fails open on network errors', async () => {
    const creds = {
      instanceId: '7105123456',
      token: 'secret-token',
      apiUrl: 'https://7105.api.greenapi.com',
    };

    fetcher.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ existsWhatsapp: false }),
    });
    expect(await checkGreenApiWhatsAppExists(creds, '966500000001')).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe(
      'https://7105.api.greenapi.com/waInstance7105123456/checkWhatsapp/secret-token',
    );
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ phoneNumber: 966500000001 }),
    });

    // Cached false hit does not refetch
    expect(await checkGreenApiWhatsAppExists(creds, '+966 50 000 0001')).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Explicit true + cache hit
    fetcher.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ existsWhatsapp: true }),
    });
    expect(await checkGreenApiWhatsAppExists(creds, '966500000002')).toBe(true);
    expect(await checkGreenApiWhatsAppExists(creds, '966500000002')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Network error fails open without poisoning cache
    fetcher.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    expect(await checkGreenApiWhatsAppExists(creds, '966500000003')).toBe(true);

    // HTTP 500 fails open
    fetcher.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    expect(await checkGreenApiWhatsAppExists(creds, '966500000003')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('validates Green API base URLs and rejects unsafe origins', () => {
    expect(resolveGreenApiBaseUrl(null)).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://7105.api.greenapi.com/')).toBe('https://7105.api.greenapi.com');
    expect(resolveGreenApiBaseUrl('https://1101.api.green-api.com')).toBe('https://1101.api.green-api.com');
    expect(resolveGreenApiBaseUrl('http://api.green-api.com')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://127.0.0.1')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://api.green-api.com.evil.test')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://user:pass@api.green-api.com')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://api.green-api.com:8443')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://api.green-api.com/waInstance123')).toBe('https://api.green-api.com');
    expect(resolveGreenApiBaseUrl('https://api.green-api.com/?token=leak')).toBe('https://api.green-api.com');
  });

  it('builds unified Green API webhook settings with stateWebhook enabled', () => {
    expect(
      buildGreenApiWebhookSettings({
        webhookUrl: 'https://sary.live/api/webhooks/greenapi',
        webhookUrlToken: 'Bearer abcdef',
      }),
    ).toMatchObject({
      webhookUrl: 'https://sary.live/api/webhooks/greenapi',
      webhookUrlToken: 'Bearer abcdef',
      incomingWebhook: 'yes',
      outgoingWebhook: 'yes',
      outgoingMessageWebhook: 'yes',
      outgoingAPIMessageWebhook: 'yes',
      stateWebhook: 'yes',
      statusInstanceWebhook: 'yes',
    });
  });
});
