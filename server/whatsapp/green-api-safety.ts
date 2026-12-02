import { registerMemoryCleanup } from '../cron/memory-cleanup';

const DEFAULT_GREEN_API_BASE_URL = 'https://api.green-api.com';
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_WHATSAPP_TTL_MS = DAY_MS;
const DEFAULT_YELLOW_CARD_PAUSE_MS = DAY_MS;
const MAX_CHECK_CACHE_ENTRIES = 10_000;
const MAX_REGISTRY_ENTRIES = 5_000;

export const GREEN_API_MIN_CAMPAIGN_DELAY_MS = 8_000;
export const GREEN_API_MAX_CAMPAIGN_DELAY_MS = 25_000;

type PacingRecord = {
  nextAllowedAt: number;
  dayKey: string;
  dailyCount: number;
};

type BreakerRecord = {
  blockedUntil: number;
  merchantId?: number;
  reason?: string;
  triggeredAt: number;
};

type ExistsCacheEntry = {
  exists: boolean;
  expiresAt: number;
};

const pacingRegistry = new Map<string, PacingRecord>();
const yellowCardRegistry = new Map<string, BreakerRecord>();
const whatsAppExistsCache = new Map<string, ExistsCacheEntry>();
const liveReplyActiveRegistry = new Map<string, number>();

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function toTimestampMs(now: Date | number): number {
  if (typeof now === 'number') return Number.isFinite(now) ? now : Date.now();
  const time = now.getTime();
  return Number.isFinite(time) ? time : Date.now();
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function toUtcDatetime3(ms: number): string {
  return new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
}

function parseDbTimestampMs(value: unknown): number {
  if (!value) return 0;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(trimmed) && !/[Z+-]\d{2}:?\d{2}$/i.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function setPacingRegistryEntry(instanceKey: string, updated: PacingRecord): void {
  if (!pacingRegistry.has(instanceKey) && pacingRegistry.size >= MAX_REGISTRY_ENTRIES) {
    const oldest = pacingRegistry.keys().next().value;
    if (oldest !== undefined) pacingRegistry.delete(oldest);
  }
  pacingRegistry.set(instanceKey, updated);
}

/**
 * Compute randomized inter-message campaign delay in [8000, 25000] ms
 * to avoid burst automation signatures on Green API numbers.
 */
export function computeGreenApiCampaignDelayMs(random: () => number = Math.random): number {
  const raw = Number(random());
  const ratio = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
  const delay = Math.round(
    GREEN_API_MIN_CAMPAIGN_DELAY_MS
      + ratio * (GREEN_API_MAX_CAMPAIGN_DELAY_MS - GREEN_API_MIN_CAMPAIGN_DELAY_MS),
  );
  return Math.min(GREEN_API_MAX_CAMPAIGN_DELAY_MS, Math.max(GREEN_API_MIN_CAMPAIGN_DELAY_MS, delay));
}

/**
 * Determine daily campaign warm-up cap based on instance age:
 * - < 7 days (or unknown): 50/day
 * - 7-29 days: 150/day
 * - 30+ days: 300/day
 * Overridable via SARI_GREEN_API_WARMUP_NEW / MID / MATURE.
 */
export function getGreenApiDailyWarmupCap(
  instanceCreatedAt: Date | string | null | undefined,
  now: Date = new Date(),
): number {
  const newCap = readPositiveIntEnv('SARI_GREEN_API_WARMUP_NEW', 50);
  const midCap = readPositiveIntEnv('SARI_GREEN_API_WARMUP_MID', 150);
  const matureCap = readPositiveIntEnv('SARI_GREEN_API_WARMUP_MATURE', 300);

  if (!instanceCreatedAt) return newCap;
  const created = instanceCreatedAt instanceof Date ? instanceCreatedAt : new Date(instanceCreatedAt);
  const createdMs = created.getTime();
  if (!Number.isFinite(createdMs)) return newCap;

  const ageDays = (now.getTime() - createdMs) / DAY_MS;
  if (ageDays < 7) return newCap;
  if (ageDays < 30) return midCap;
  return matureCap;
}

/**
 * Validate and resolve a Green API base URL. Only HTTPS origins on
 * green-api.com or greenapi.com without credentials, ports, paths, or query are accepted.
 */
export function resolveGreenApiBaseUrl(apiUrl?: string | null): string {
  if (!apiUrl || typeof apiUrl !== 'string') return DEFAULT_GREEN_API_BASE_URL;
  const trimmed = apiUrl.trim();
  if (!trimmed) return DEFAULT_GREEN_API_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    const isAllowedHost = ['api.green-api.com', 'api.greenapi.com'].some(
      host => hostname === host || hostname.endsWith(`.${host}`),
    );
    if (
      !isAllowedHost
      || parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || parsed.port
      || (parsed.pathname !== '/' && parsed.pathname !== '')
      || parsed.search
      || parsed.hash
    ) {
      return DEFAULT_GREEN_API_BASE_URL;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_GREEN_API_BASE_URL;
  }
}

export function assertStrictGreenApiUrl(apiUrl: string): string {
  const trimmed = String(apiUrl || '').trim();
  if (!trimmed) throw new Error('Green API URL is required');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Green API URL format');
  }
  const hostname = parsed.hostname.toLowerCase();
  const isAllowedHost = ['api.green-api.com', 'api.greenapi.com'].some(
    host => hostname === host || hostname.endsWith(`.${host}`),
  );
  if (
    !isAllowedHost
    || parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || parsed.port
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Only strict HTTPS Green API origins are allowed');
  }
  return parsed.origin;
}

/** Get the earliest epoch ms timestamp when the instance may send its next campaign message. */
export function getGreenApiNextAllowedAt(instanceKey: string): number {
  if (!instanceKey) return 0;
  return pacingRegistry.get(instanceKey)?.nextAllowedAt ?? 0;
}

/** Get the number of campaign sends recorded today (UTC) for an instance. */
export function getGreenApiDailySendCount(
  instanceKey: string,
  now: Date | number = new Date(),
): number {
  if (!instanceKey) return 0;
  const record = pacingRegistry.get(instanceKey);
  if (!record) return 0;
  const dayKey = utcDayKey(toTimestampMs(now));
  return record.dayKey === dayKey ? record.dailyCount : 0;
}

/** Record a campaign send for an instance, advancing nextAllowedAt by [8s, 25s] and incrementing today's count. */
export function recordGreenApiCampaignSend(
  instanceKey: string,
  now: Date | number = new Date(),
  random: () => number = Math.random,
): { nextAllowedAt: number; dailyCount: number; dayKey: string } {
  const nowMs = toTimestampMs(now);
  const dayKey = utcDayKey(nowMs);
  const existing = pacingRegistry.get(instanceKey);
  const dailyCount = existing && existing.dayKey === dayKey ? existing.dailyCount + 1 : 1;
  const nextAllowedAt = nowMs + computeGreenApiCampaignDelayMs(random);
  const updated: PacingRecord = { nextAllowedAt, dayKey, dailyCount };
  setPacingRegistryEntry(instanceKey, updated);
  return updated;
}

/**
 * Trip the 24h Yellow Card circuit breaker for an instance immediately in memory,
 * persist on `whatsapp_instances`, and safely defer pending/failed campaign outbox rows.
 */
export async function triggerGreenApiYellowCardBreaker(
  instanceId: string,
  merchantId?: number,
  reason = 'green_api_yellow_card',
): Promise<{ blockedUntil: number }> {
  const pauseMs = readPositiveIntEnv('SARI_GREEN_API_YELLOW_CARD_PAUSE_MS', DEFAULT_YELLOW_CARD_PAUSE_MS);
  const nowMs = Date.now();
  const blockedUntil = nowMs + pauseMs;
  if (instanceId) {
    const key = String(instanceId);
    if (!yellowCardRegistry.has(key) && yellowCardRegistry.size >= MAX_REGISTRY_ENTRIES) {
      const oldest = yellowCardRegistry.keys().next().value;
      if (oldest !== undefined) yellowCardRegistry.delete(oldest);
    }
    yellowCardRegistry.set(key, {
      blockedUntil,
      merchantId,
      reason,
      triggeredAt: nowMs,
    });
  }

  let pool: any = null;
  try {
    const dbMod = await import('../db');
    pool = typeof dbMod.getPool === 'function' ? await dbMod.getPool() : null;
  } catch {
    pool = null;
  }

  if (pool && instanceId) {
    try {
      await pool.execute(
        `UPDATE whatsapp_instances
            SET yellow_card_blocked_until = ?,
                yellow_card_reason = ?
          WHERE instance_id = ?`,
        [toUtcDatetime3(blockedUntil), String(reason || 'green_api_yellow_card').slice(0, 255), String(instanceId)],
      );
    } catch {
      // Optional DB persistence must never throw or block webhook acknowledgement
    }
  }

  if (pool && merchantId && Number.isSafeInteger(merchantId) && merchantId > 0) {
    try {
      const pauseSeconds = Math.max(60, Math.round(pauseMs / 1000));
      await pool.execute(
        `UPDATE campaign_delivery_outbox
            SET available_at = GREATEST(available_at, DATE_ADD(NOW(3), INTERVAL ? SECOND)),
                last_error = ?
          WHERE merchant_id = ? AND status IN ('pending', 'failed')`,
        [pauseSeconds, reason.slice(0, 100), merchantId],
      );
    } catch {
      // Optional DB pause must never throw or block webhook acknowledgement
    }
  }

  return { blockedUntil };
}

/** Return true if the instance currently has an active Yellow Card circuit breaker. */
export function isGreenApiYellowCardBlocked(
  instanceId: string,
  now: Date | number = new Date(),
): boolean {
  if (!instanceId) return false;
  const entry = yellowCardRegistry.get(String(instanceId));
  if (!entry) return false;
  if (toTimestampMs(now) >= entry.blockedUntil) {
    yellowCardRegistry.delete(String(instanceId));
    return false;
  }
  return true;
}

/**
 * Persistent Yellow Card check: reads in-memory cache first, then falls back to
 * `whatsapp_instances.yellow_card_blocked_until` and hydrates the local cache.
 * Fails open cleanly to in-memory state if DB/columns are unavailable.
 */
export async function isGreenApiYellowCardBlockedPersistent(
  instanceId: string,
  now: Date | number = new Date(),
): Promise<boolean> {
  if (!instanceId) return false;
  if (isGreenApiYellowCardBlocked(instanceId, now)) return true;

  try {
    const dbMod = await import('../db');
    const pool = typeof dbMod.getPool === 'function' ? await dbMod.getPool() : null;
    if (!pool) return false;

    const [rows] = await pool.execute(
      `SELECT yellow_card_blocked_until, yellow_card_reason, merchant_id
         FROM whatsapp_instances
        WHERE instance_id = ?
        LIMIT 1`,
      [String(instanceId)],
    );
    const row = Array.isArray(rows) ? (rows as any[])[0] : undefined;
    if (!row) return false;

    const blockedUntilMs = parseDbTimestampMs(row.yellow_card_blocked_until);
    const nowMs = toTimestampMs(now);
    if (blockedUntilMs > nowMs) {
      const key = String(instanceId);
      if (!yellowCardRegistry.has(key) && yellowCardRegistry.size >= MAX_REGISTRY_ENTRIES) {
        const oldest = yellowCardRegistry.keys().next().value;
        if (oldest !== undefined) yellowCardRegistry.delete(oldest);
      }
      yellowCardRegistry.set(key, {
        blockedUntil: blockedUntilMs,
        merchantId: row.merchant_id ? Number(row.merchant_id) : undefined,
        reason: row.yellow_card_reason ? String(row.yellow_card_reason) : undefined,
        triggeredAt: nowMs,
      });
      return true;
    }
  } catch {
    // Fail open cleanly to in-memory cache if DB or migration columns are absent
  }
  return false;
}

/**
 * Persistent pacing reader: reads `campaign_daily_day`, `campaign_daily_count`, and
 * `campaign_next_allowed_at` from `whatsapp_instances` and merges max with in-memory state.
 */
export async function getGreenApiPacingStatePersistent(
  instanceId: string,
  now: Date | number = new Date(),
): Promise<{ nextAllowedAt: number; dailyCount: number; dayKey: string }> {
  const nowMs = toTimestampMs(now);
  const dayKey = utcDayKey(nowMs);
  if (!instanceId) return { nextAllowedAt: 0, dailyCount: 0, dayKey };

  const key = String(instanceId);
  let nextAllowedAt = getGreenApiNextAllowedAt(key);
  let dailyCount = getGreenApiDailySendCount(key, nowMs);

  try {
    const dbMod = await import('../db');
    const pool = typeof dbMod.getPool === 'function' ? await dbMod.getPool() : null;
    if (pool) {
      const [rows] = await pool.execute(
        `SELECT campaign_daily_day, campaign_daily_count, campaign_next_allowed_at
           FROM whatsapp_instances
          WHERE instance_id = ?
          LIMIT 1`,
        [key],
      );
      const row = Array.isArray(rows) ? (rows as any[])[0] : undefined;
      if (row) {
        const dbNextAllowedAt = parseDbTimestampMs(row.campaign_next_allowed_at);
        const dbDay = row.campaign_daily_day ? String(row.campaign_daily_day).slice(0, 10) : '';
        const dbDailyCount = dbDay === dayKey ? Math.max(0, Number(row.campaign_daily_count || 0)) : 0;
        nextAllowedAt = Math.max(nextAllowedAt, dbNextAllowedAt);
        dailyCount = Math.max(dailyCount, dbDailyCount);
        if (nextAllowedAt > 0 || dailyCount > 0) {
          setPacingRegistryEntry(key, { nextAllowedAt, dayKey, dailyCount });
        }
      }
    }
  } catch {
    // Fail open cleanly to in-memory cache
  }

  return { nextAllowedAt, dailyCount, dayKey };
}

/**
 * Record a campaign send in memory AND atomically persist daily count and pacing timestamp
 * to `whatsapp_instances`.
 */
export async function recordGreenApiCampaignSendPersistent(
  instanceId: string,
  delayMs?: number,
  now: Date | number = new Date(),
): Promise<{ nextAllowedAt: number; dailyCount: number; dayKey: string }> {
  const nowMs = toTimestampMs(now);
  const dayKey = utcDayKey(nowMs);
  const key = String(instanceId);
  const effectiveDelayMs = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
    ? delayMs
    : computeGreenApiCampaignDelayMs();

  const existing = pacingRegistry.get(key);
  const dailyCount = existing && existing.dayKey === dayKey ? existing.dailyCount + 1 : 1;
  const nextAllowedAt = nowMs + effectiveDelayMs;
  const updated: PacingRecord = { nextAllowedAt, dayKey, dailyCount };
  setPacingRegistryEntry(key, updated);

  if (key) {
    try {
      const dbMod = await import('../db');
      const pool = typeof dbMod.getPool === 'function' ? await dbMod.getPool() : null;
      if (pool) {
        await pool.execute(
          `UPDATE whatsapp_instances
              SET campaign_daily_count = IF(campaign_daily_day = ?, campaign_daily_count + 1, 1),
                  campaign_daily_day = ?,
                  campaign_next_allowed_at = ?
            WHERE instance_id = ?`,
          [dayKey, dayKey, toUtcDatetime3(nextAllowedAt), key],
        );
      }
    } catch {
      // Fail open cleanly if DB or migration columns are absent
    }
  }

  return updated;
}

/** Manually clear an active Yellow Card circuit breaker for an instance. */
export function clearGreenApiYellowCardBreaker(instanceId: string): void {
  if (!instanceId) return;
  yellowCardRegistry.delete(String(instanceId));
}

/**
 * Verify whether a phone number is registered on WhatsApp via Green API `checkWhatsapp`,
 * using a 24h in-memory TTL cache. Fails open (`true`) on transient errors or unexpected responses;
 * returns `false` ONLY when Green API explicitly confirms `{ existsWhatsapp: false }`.
 */
export async function checkGreenApiWhatsAppExists(
  credentials: { instanceId: string; token: string; apiUrl?: string | null },
  phoneNumber: string,
): Promise<boolean> {
  const instanceId = String(credentials?.instanceId || '').trim();
  const token = String(credentials?.token || '').trim();
  const digits = String(phoneNumber || '').replace(/\D/g, '');
  if (!instanceId || !token || digits.length < 7 || digits.length > 15) {
    return true;
  }

  const nowMs = Date.now();
  const cacheKey = `${instanceId}:${digits}`;
  const cached = whatsAppExistsCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > nowMs) {
      whatsAppExistsCache.delete(cacheKey);
      whatsAppExistsCache.set(cacheKey, cached);
      return cached.exists;
    }
    whatsAppExistsCache.delete(cacheKey);
  }

  try {
    const baseUrl = resolveGreenApiBaseUrl(credentials.apiUrl);
    const response = await fetch(
      `${baseUrl}/waInstance${encodeURIComponent(instanceId)}/checkWhatsapp/${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: Number(digits) }),
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
      },
    );

    if (!response.ok) {
      return true;
    }

    const data = await response.json() as { existsWhatsapp?: unknown } | null;
    if (!data || typeof data !== 'object') {
      return true;
    }

    if (data.existsWhatsapp === false) {
      if (whatsAppExistsCache.size >= MAX_CHECK_CACHE_ENTRIES) {
        const firstKey = whatsAppExistsCache.keys().next().value;
        if (firstKey !== undefined) whatsAppExistsCache.delete(firstKey);
      }
      whatsAppExistsCache.set(cacheKey, { exists: false, expiresAt: nowMs + CHECK_WHATSAPP_TTL_MS });
      return false;
    }

    if (data.existsWhatsapp === true) {
      if (whatsAppExistsCache.size >= MAX_CHECK_CACHE_ENTRIES) {
        const firstKey = whatsAppExistsCache.keys().next().value;
        if (firstKey !== undefined) whatsAppExistsCache.delete(firstKey);
      }
      whatsAppExistsCache.set(cacheKey, { exists: true, expiresAt: nowMs + CHECK_WHATSAPP_TTL_MS });
    }

    return true;
  } catch {
    return true;
  }
}

/**
 * Unified Green API `setSettings` webhook configuration payload shared across
 * legacy approval flows and tenant workspace verification.
 */
export function buildGreenApiWebhookSettings(options: {
  webhookUrl: string;
  webhookUrlToken: string;
  includePreferences?: boolean;
}): Record<string, string | number> {
  return {
    webhookUrl: options.webhookUrl,
    webhookUrlToken: options.webhookUrlToken,
    incomingWebhook: 'yes',
    outgoingWebhook: 'yes',
    outgoingMessageWebhook: 'yes',
    outgoingAPIMessageWebhook: 'yes',
    stateWebhook: 'yes',
    statusInstanceWebhook: 'yes',
    deviceWebhook: 'no',
    ...(options.includePreferences !== false
      ? {
          delaySendMessagesMilliseconds: 500,
          markIncomingMessagesReaded: 'yes',
          markIncomingMessagesReadedOnReply: 'yes',
          keepOnlineStatus: 'yes',
        }
      : {}),
  };
}

/** Mark a Green API instance as actively sending a live customer reply so campaigns defer briefly. */
export function markGreenApiLiveReplyActive(
  instanceId: string,
  ttlMs = 12_000,
  now: Date | number = new Date(),
): void {
  if (!instanceId) return;
  const key = String(instanceId);
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(60_000, ttlMs) : 12_000;
  if (!liveReplyActiveRegistry.has(key) && liveReplyActiveRegistry.size >= MAX_REGISTRY_ENTRIES) {
    const oldest = liveReplyActiveRegistry.keys().next().value;
    if (oldest !== undefined) liveReplyActiveRegistry.delete(oldest);
  }
  liveReplyActiveRegistry.set(key, toTimestampMs(now) + safeTtlMs);
}

/** Return true if a live customer reply is currently active on this Green API instance. */
export function isGreenApiLiveReplyActive(
  instanceId: string,
  now: Date | number = new Date(),
): boolean {
  if (!instanceId) return false;
  const key = String(instanceId);
  const expiresAt = liveReplyActiveRegistry.get(key);
  if (!expiresAt) return false;
  if (toTimestampMs(now) >= expiresAt) {
    liveReplyActiveRegistry.delete(key);
    return false;
  }
  return true;
}

registerMemoryCleanup('green-api-safety', () => {
  const nowMs = Date.now();
  const today = utcDayKey(nowMs);
  let removed = 0;
  yellowCardRegistry.forEach((entry, k) => {
    if (nowMs >= entry.blockedUntil) {
      yellowCardRegistry.delete(k);
      removed++;
    }
  });
  pacingRegistry.forEach((entry, k) => {
    if (entry.dayKey !== today && entry.nextAllowedAt <= nowMs) {
      pacingRegistry.delete(k);
      removed++;
    }
  });
  whatsAppExistsCache.forEach((entry, k) => {
    if (nowMs >= entry.expiresAt) {
      whatsAppExistsCache.delete(k);
      removed++;
    }
  });
  liveReplyActiveRegistry.forEach((expiresAt, k) => {
    if (nowMs >= expiresAt) {
      liveReplyActiveRegistry.delete(k);
      removed++;
    }
  });
  return removed;
});

/** Reset in-memory Green API safety registries (for unit tests). */
export function resetGreenApiSafetyStateForTests(): void {
  pacingRegistry.clear();
  yellowCardRegistry.clear();
  whatsAppExistsCache.clear();
  liveReplyActiveRegistry.clear();
}
