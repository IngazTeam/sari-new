/**
 * Sales Intelligence Conductor — The Strategic Brain (Periodic)
 * 
 * Background job that periodically analyzes sales outcomes and
 * builds a per-merchant Playbook consumed by the real-time Strategist.
 * 
 * Daily: Analyze strategy effectiveness, update winning phrases
 * Weekly: Review objection patterns, adjust playbook weights
 * 
 * Reads from existing tables:
 * - sari_strategy_metrics (recordStrategyUse/markStrategySuccess)
 * - sari_learning_signals (Learning Engine)
 * - customer_profiles (Customer Intelligence)
 * 
 * The Conductor does NOT talk to GPT — it's pure analytics.
 */

import { getAllMerchants, getPool } from '../db';
import { assertRuntimeSchema } from '../db/schema-readiness';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { parseObjectionWindow, prepareObjectionWindow, readVerifiedObjections } from './sales-objection-evidence';

// ═══════════════════════════════════════════════════════════════
// Types — MerchantPlaybook
// ═══════════════════════════════════════════════════════════════

export interface StrategyWeight {
  strategy: string;
  intent: string;
  successRate: number;      // 0-1
  sampleSize: number;
  lastUpdated: Date;
}

export interface WinningPhrase {
  phrase: string;
  conversionLift: number;   // percentage
  sampleSize: number;
}

export interface RecoveryTiming {
  type: string;
  bestDelayHours: number;
  successRate: number;
}

export interface GoldenHour {
  day: number;              // 0=Sun, 5=Fri
  hour: number;
  conversionRate: number;
}

export interface TopObjection {
  objection: string;
  bestStrategy: string | null;
  winRate: number | null;
  frequency: number;
  independentConversations: number;
}

export interface MerchantPlaybook {
  merchantId: number;
  strategyWeights: StrategyWeight[];
  winningPhrases: WinningPhrase[];
  recoveryTimings: RecoveryTiming[];
  goldenHours: GoldenHour[];
  topObjections: TopObjection[];
  lastDailyUpdate: Date | null;
  lastWeeklyUpdate: Date | null;
}

// ═══════════════════════════════════════════════════════════════
// Durable descriptive analysis
// ═══════════════════════════════════════════════════════════════




/**
 * Get the playbook for a merchant. Reads the persisted version shared by all workers.
 */
export async function getPlaybook(merchantId: number): Promise<MerchantPlaybook> {
  z.number().int().positive().safe().parse(merchantId);
  const pool = await getPool();
  if (!pool) throw new Error('DB unavailable');
  await assertRuntimeSchema('sales playbook', [{ table: 'ai_sales_playbooks' }]);
  const c = await pool.getConnection();
  try {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await c.query('START TRANSACTION READ ONLY');
    const [rows] = await c.execute<any[]>('SELECT * FROM ai_sales_playbooks WHERE merchant_id = ?', [merchantId]);
    const row = rows[0], result = createEmptyPlaybook(merchantId);
    if (row) {
      const daily = typeof row.daily_analysis === 'string' ? JSON.parse(row.daily_analysis) : row.daily_analysis;
      if (daily?.schemaVersion === 1) {
        result.strategyWeights = daily.strategyWeights || [];
        result.goldenHours = daily.goldenHours || [];
        result.lastDailyUpdate = new Date(row.daily_updated_at);
      }
      const weekly = parseObjectionWindow(row.weekly_analysis, row.weekly_updated_at);
      if (weekly) {
        result.topObjections = await readVerifiedObjections(c, merchantId, weekly);
        result.lastWeeklyUpdate = new Date(row.weekly_updated_at);
      }
    }
    await c.commit();
    return result;
  } finally {
    try { await c.rollback(); } finally { c.release(); }
  }
}

async function saveAnalysis(merchantId: number, kind: 'daily' | 'weekly', payload: unknown, connection?: PoolConnection): Promise<void> {
  const pool = connection || await getPool();
  if (!pool) throw new Error('DB unavailable');
  await assertRuntimeSchema('sales playbook', [{ table: 'ai_sales_playbooks' }]);
  // Each job replaces only its own section. Concurrent daily/weekly workers cannot erase each other.
  await pool.execute(`INSERT INTO ai_sales_playbooks (merchant_id, ${kind}_analysis, ${kind}_updated_at)
    VALUES (?, ?, UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE
    ${kind}_analysis=VALUES(${kind}_analysis), ${kind}_updated_at=VALUES(${kind}_updated_at), revision=revision+1`,
    [merchantId, JSON.stringify(payload)]);
}

function createEmptyPlaybook(merchantId: number): MerchantPlaybook {
  return {
    merchantId,
    strategyWeights: [],
    winningPhrases: [],
    recoveryTimings: [
      { type: 'silent_hesitator', bestDelayHours: 2.5, successRate: 0 },
      { type: 'cart_abandoner', bestDelayHours: 1, successRate: 0 },
      { type: 'ghost', bestDelayHours: 24, successRate: 0 },
      { type: 'post_inquiry', bestDelayHours: 48, successRate: 0 },
    ],
    goldenHours: [],
    topObjections: [],
    lastDailyUpdate: null,
    lastWeeklyUpdate: null,
  };
}

// ═══════════════════════════════════════════════════════════════
// Daily Analysis — Strategy Effectiveness
// ═══════════════════════════════════════════════════════════════

/**
 * Run daily analysis for a merchant. Updates strategy weights.
 * Called by a background cron job.
 */
export async function runDailyAnalysis(merchantId: number): Promise<void> {
  const pool = await getPool();
  if (!pool) return;

  const playbook = createEmptyPlaybook(merchantId);

  try {
    // 1. Analyze strategy success rates from sari_strategy_metrics
    const [rows] = await pool.execute(
      `SELECT strategy, 
              COUNT(*) as total_uses,
              SUM(CASE WHEN led_to_purchase = 1 THEN 1 ELSE 0 END) as successes
       FROM sari_strategy_metrics 
       WHERE merchant_id = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       GROUP BY strategy`,
      [merchantId]
    );

    const strategyRows = (rows as any[]) || [];
    playbook.strategyWeights = strategyRows.map((row: any) => ({
      strategy: row.strategy,
      intent: 'all', // Will be refined in weekly analysis
      successRate: row.total_uses > 0 ? row.successes / row.total_uses : 0,
      sampleSize: row.total_uses,
      lastUpdated: new Date(),
    }));

    // 2. Analyze conversion by hour (golden hours)
    const [hourRows] = await pool.execute(
      `SELECT HOUR(created_at) as hour,
              DAYOFWEEK(created_at) as day_of_week,
              COUNT(*) as total,
              SUM(CASE WHEN led_to_purchase = 1 THEN 1 ELSE 0 END) as successes
       FROM sari_strategy_metrics
       WHERE merchant_id = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
       GROUP BY HOUR(created_at), DAYOFWEEK(created_at)
       HAVING total >= 3
       ORDER BY (successes/total) DESC
       LIMIT 10`,
      [merchantId]
    );

    playbook.goldenHours = ((hourRows as any[]) || []).map((row: any) => ({
      day: row.day_of_week - 1, // MySQL DAYOFWEEK is 1=Sun
      hour: row.hour,
      conversionRate: row.total > 0 ? row.successes / row.total : 0,
    }));

    playbook.lastDailyUpdate = new Date();
    await saveAnalysis(merchantId, 'daily', { schemaVersion: 1, measurement: 'descriptive_legacy_association',
      windowDays: { strategy: 7, hours: 30 }, strategyWeights: playbook.strategyWeights, goldenHours: playbook.goldenHours });
    await refreshVerifiedOutcomesCache(merchantId).catch(() => {});

    console.log(`[Conductor] Daily analysis complete for merchant ${merchantId}: ${playbook.strategyWeights.length} strategies analyzed`);
  } catch (err) {
    console.warn(`[Conductor] Daily analysis failed for merchant ${merchantId}:`, err);
  }
}

// ═══════════════════════════════════════════════════════════════
// Weekly Analysis — Deeper Patterns
// ═══════════════════════════════════════════════════════════════

/**
 * Run weekly deep analysis for a merchant.
 * Analyzes objection patterns and strategy-intent combinations.
 */
export async function runWeeklyAnalysis(merchantId: number): Promise<void> {
  z.number().int().positive().safe().parse(merchantId);
  const pool = await getPool();
  if (!pool) return;
  const c = await pool.getConnection();
  try {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await c.beginTransaction();
    // Serialize publication before taking the read snapshot. A waiting older job
    // must observe the new boundary instead of overwriting a newer publication.
    // The seed is uncommitted and disappears on failure; saveAnalysis advances it to revision 1.
    await c.execute(`INSERT INTO ai_sales_playbooks (merchant_id, revision) VALUES (?,0)
      ON DUPLICATE KEY UPDATE merchant_id=VALUES(merchant_id)`, [merchantId]);
    const window = await prepareObjectionWindow(c, merchantId);
    const objections = await readVerifiedObjections(c, merchantId, window);
    await saveAnalysis(merchantId, 'weekly', window, c);
    await c.commit();
    console.log(`[Conductor] Weekly analysis complete for merchant ${merchantId}: ${objections.length} verified objection patterns found`);
  } catch (err) {
    console.warn(`[Conductor] Weekly analysis failed for merchant ${merchantId}:`, err);
  } finally {
    try { await c.rollback(); } finally { c.release(); }
  }
}

// ═══════════════════════════════════════════════════════════════
// Verified Outcomes Cache & Queries (ai_purchase_outcomes, sampleSize >= 10)
// ═══════════════════════════════════════════════════════════════

const MIN_VERIFIED_SAMPLE_SIZE = 10;
const OUTCOME_CACHE_TTL_MS = 15 * 60_000;
const _verifiedStrategyCache = new Map<string, { strategy: string | null; expiresAt: number }>();
const _verifiedPhrasesCache = new Map<number, { phrases: WinningPhrase[]; expiresAt: number }>();

/**
 * Query verified purchase outcomes joined with strategy metrics (`sampleSize >= 10`).
 * Safely returns `null` when DB is unavailable or sample size < 10.
 */
export async function queryVerifiedBestStrategy(merchantId: number, intent: string): Promise<string | null> {
  if (!Number.isSafeInteger(merchantId) || merchantId <= 0 || !intent) return null;
  try {
    const pool = await getPool();
    if (!pool) return null;
    const [rows] = await pool.execute<any[]>(
      `SELECT m.strategy, COUNT(DISTINCT o.id) AS verified_count
       FROM ai_purchase_outcomes o
       JOIN sari_strategy_metrics m
         ON m.merchant_id = o.merchant_id AND m.conversation_id = o.conversation_id
       WHERE o.merchant_id = ?
         AND o.outcome_type = 'purchase_completed'
         AND o.schema_version = 1
         AND o.created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)
       GROUP BY m.strategy
       HAVING verified_count >= ?
       ORDER BY verified_count DESC
       LIMIT 1`,
      [merchantId, MIN_VERIFIED_SAMPLE_SIZE]
    );
    const best = (rows || [])[0];
    const strategy = best && Number(best.verified_count) >= MIN_VERIFIED_SAMPLE_SIZE && typeof best.strategy === 'string'
      ? best.strategy
      : null;
    _verifiedStrategyCache.set(`${merchantId}:${intent}`, { strategy, expiresAt: Date.now() + OUTCOME_CACHE_TTL_MS });
    return strategy;
  } catch {
    return null;
  }
}

/**
 * Query verified winning phrases from conversations with confirmed `ai_purchase_outcomes` (`sampleSize >= 10`).
 * Safely returns `[]` when DB is unavailable or sample size < 10.
 */
export async function queryVerifiedWinningPhrases(merchantId: number): Promise<WinningPhrase[]> {
  if (!Number.isSafeInteger(merchantId) || merchantId <= 0) return [];
  try {
    const pool = await getPool();
    if (!pool) return [];
    const [rows] = await pool.execute<any[]>(
      `SELECT m.strategy AS phrase,
              COUNT(DISTINCT o.id) AS verified_count,
              COUNT(DISTINCT m.conversation_id) AS total_convs
       FROM sari_strategy_metrics m
       LEFT JOIN ai_purchase_outcomes o
         ON o.merchant_id = m.merchant_id
         AND o.conversation_id = m.conversation_id
         AND o.outcome_type = 'purchase_completed'
         AND o.schema_version = 1
       WHERE m.merchant_id = ?
         AND m.created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)
       GROUP BY m.strategy
       HAVING verified_count >= ?
       ORDER BY (verified_count / GREATEST(total_convs, 1)) DESC, verified_count DESC
       LIMIT 5`,
      [merchantId, MIN_VERIFIED_SAMPLE_SIZE]
    );
    const phrases: WinningPhrase[] = (rows || [])
      .filter((r: any) => Number(r.verified_count) >= MIN_VERIFIED_SAMPLE_SIZE && typeof r.phrase === 'string')
      .map((r: any) => {
        const sampleSize = Number(r.verified_count);
        const total = Math.max(sampleSize, Number(r.total_convs || sampleSize));
        return {
          phrase: r.phrase,
          conversionLift: Math.round((sampleSize / total) * 100),
          sampleSize,
        };
      });
    _verifiedPhrasesCache.set(merchantId, { phrases, expiresAt: Date.now() + OUTCOME_CACHE_TTL_MS });
    return phrases;
  } catch {
    return [];
  }
}

export async function refreshVerifiedOutcomesCache(merchantId: number): Promise<void> {
  await Promise.all([
    queryVerifiedBestStrategy(merchantId, 'objecting'),
    queryVerifiedBestStrategy(merchantId, 'hesitating'),
    queryVerifiedWinningPhrases(merchantId),
  ]);
}

// ═══════════════════════════════════════════════════════════════
// Public API — Called by Strategist
// ═══════════════════════════════════════════════════════════════

/**
 * Get the best strategy for an intent based on verified `ai_purchase_outcomes` (`sampleSize >= 10`).
 * Synchronous cache-backed accessor returning null if unverified or sample < 10.
 */
export function getBestStrategy(merchantId: number, intent: string): string | null {
  const cached = _verifiedStrategyCache.get(`${merchantId}:${intent}`);
  if (!cached || cached.expiresAt <= Date.now()) return null;
  return cached.strategy;
}

/**
 * Check if current time is a golden hour for this merchant.
 */
export function isGoldenHour(merchantId: number): boolean {
  // A time-of-day correlation from three messages is not permission to press for a sale.
  return false;
}

/**
 * Get winning phrases backed by verified `ai_purchase_outcomes` (`sampleSize >= 10`).
 */
export function getWinningPhrases(merchantId: number): WinningPhrase[] {
  const cached = _verifiedPhrasesCache.get(merchantId);
  if (!cached || cached.expiresAt <= Date.now()) return [];
  return cached.phrases;
}

// ═══════════════════════════════════════════════════════════════
// Cron Entry Points
// ═══════════════════════════════════════════════════════════════

/**
 * Run daily analysis for all active merchants.
 * Should be called by a daily cron job.
 */
export async function runDailyForAllMerchants(): Promise<void> {
  try {
    const merchants = await getAllMerchants();
    for (const merchant of merchants) {
      try {
        await runDailyAnalysis(merchant.id);
      } catch { /* continue with other merchants */ }
    }
    console.log(`[Conductor] Daily batch complete: ${merchants.length} merchants`);
  } catch (err) {
    console.warn('[Conductor] Daily batch failed:', err);
  }
}

/**
 * Run weekly analysis for all active merchants.
 * Should be called by a weekly cron job.
 */
export async function runWeeklyForAllMerchants(): Promise<void> {
  try {
    const merchants = await getAllMerchants();
    for (const merchant of merchants) {
      try {
        await runWeeklyAnalysis(merchant.id);
      } catch { /* continue with other merchants */ }
    }
    console.log(`[Conductor] Weekly batch complete: ${merchants.length} merchants`);
  } catch (err) {
    console.warn('[Conductor] Weekly batch failed:', err);
  }
}
