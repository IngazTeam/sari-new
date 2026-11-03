import { formatProductPrice } from '../../shared/product-money';
/**
 * Sari REST API — Public Integration Layer
 * 
 * Exposes Sari's brain, products, conversations, and management
 * as a REST API for integration with external services (Byaan, Salla, Zid, etc.)
 * 
 * Authentication: API Key in Authorization header
 * Format: Authorization: Bearer sari_sk_xxxxxxxxxxxxx
 * 
 * Security:
 * - Per-merchant API keys stored in DB
 * - Rate limiting: 100 req/min per key
 * - HMAC signature validation (optional, for webhooks)
 * - All endpoints scoped to authenticated merchant
 */

import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import {
  createExtractedFaq,
  createProduct,
  getKnowledgeDocByMerchantId,
  getMerchantById,
  getPool,
  getProductsByMerchantId,
  updateProduct,
} from '../db';
import { assertRuntimeSchema } from '../db/schema-readiness';
import { decryptSecret, encryptSecret } from '../security/secrets';
import {
  normalizeByaanApiBaseUrl,
  normalizeByaanTenantDomain,
  verifyByaanSignedRequest,
} from '../integrations/byaan-security';
import { registerMerchantAccount } from '../accounts/lifecycle';
import { privacyHashExact } from '../accounts/privacy-hash';
import { deliverEmailVerification } from '../accounts/email-verification-delivery';
import { buildPublicUrl } from '../utils/public-url';
import {
  ApiKeyScope,
  encodeApiKeyPermissions,
  hasApiKeyScope,
  normalizeApiKeyScopes,
  parseApiKeyPermissions,
  requiredApiKeyScope,
} from './api-key-permissions';
import {
  normalizeApiListPagination,
  normalizePlatformConversationQuery,
  normalizePlatformEnrollmentQuery,
} from './api-read-model-core';
import {
  getApiKnowledgeOverview,
  getPlatformConversationMetrics,
  listApiConversations,
  listApiFaqs,
  listPlatformConversations,
  listApiProducts,
} from './api-read-model';
import { reserveApiRateLimit } from './distributed-rate-limit';
import {
  getPublicWhatsAppInstanceCounts,
  listPublicWhatsAppInstances,
  mutateRestWhatsAppInstance,
  normalizeRestInstanceId,
  normalizeRestInstanceMutationBody,
  RestInstanceMutationBusyError,
  RestInstanceValidationError,
  type RestInstanceMutationResult,
} from './instance-lifecycle';

// ═══════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════

interface AuthenticatedRequest extends Request {
  merchant?: any;
  apiKeyId?: number;
  apiKeyHash?: string;
  apiKeyScopes?: ApiKeyScope[];
}

interface PlatformRequest extends Request {
  platform?: string;
  tenantDomain?: string;
  tenantMerchant?: any;
  rawBody?: Buffer;
}

// ═══════════════════════════════════════════════════════════════
// API Key Management (DB-backed)
// ═══════════════════════════════════════════════════════════════

async function ensureApiKeysTable() {
  await assertRuntimeSchema('public API keys', [{ table: 'sari_api_keys' }]);
}

/** Generate a new API key for a merchant */
export async function generateApiKey(
  merchantId: number,
  label: string = 'Default Key',
  scopes?: unknown,
): Promise<{ key: string; prefix: string; permissions: ApiKeyScope[] }> {
  if (!Number.isSafeInteger(merchantId) || merchantId <= 0) throw new Error('Invalid merchant for API key');
  if (typeof label !== 'string' || !label.trim() || label.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new Error('Invalid API key label');
  }
  await ensureApiKeysTable();
  const pool = await getPool();
  if (!pool) throw new Error('Database connection failed');

  const permissions = normalizeApiKeyScopes(scopes);
  const encodedPermissions = encodeApiKeyPermissions(permissions);

  // Generate: sari_sk_ + 32 random hex chars
  const rawKey = `sari_sk_${crypto.randomBytes(24).toString('hex')}`;
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const keyPrefix = rawKey.substring(0, 12); // sari_sk_xxxx

  await pool.execute(
    `INSERT INTO sari_api_keys (merchant_id, key_hash, key_prefix, label, permissions) VALUES (?, ?, ?, ?, ?)`,
    [merchantId, keyHash, keyPrefix, label.trim(), encodedPermissions]
  );

  return { key: rawKey, prefix: keyPrefix, permissions };
}

/** Validate an API key and return the merchant */
async function validateApiKey(key: string): Promise<{ merchant: any; keyId: number; keyHash: string; scopes: ApiKeyScope[] } | null> {
  await ensureApiKeysTable();
  const pool = await getPool();
  if (!pool) return null;

  const keyHash = crypto.createHash('sha256').update(key).digest('hex');

  const [rows] = await pool.execute(
    `SELECT id, merchant_id, permissions, is_active, expires_at FROM sari_api_keys WHERE key_hash = ? LIMIT 1`,
    [keyHash]
  );

  if (!rows || (rows as any[]).length === 0) return null;
  const apiKeyRow = (rows as any[])[0];

  // Check active
  if (!apiKeyRow.is_active) return null;

  // Check expiry
  if (apiKeyRow.expires_at && new Date(apiKeyRow.expires_at) < new Date()) return null;

  // Get merchant
  const merchant = await getMerchantById(apiKeyRow.merchant_id);
  if (!merchant || merchant.status !== 'active') return null;

  const scopes = parseApiKeyPermissions(apiKeyRow.permissions);
  if (!scopes) {
    console.warn(`[SariAPI] API key ${apiKeyRow.id} has invalid permissions and was denied`);
    return { merchant, keyId: apiKeyRow.id, keyHash, scopes: [] };
  }

  // Update last_used_at (fire-and-forget)
  pool.execute(
    `UPDATE sari_api_keys SET last_used_at = NOW() WHERE id = ?`,
    [apiKeyRow.id]
  ).catch(() => {});

  return { merchant, keyId: apiKeyRow.id, keyHash, scopes };
}

// ═══════════════════════════════════════════════════════════════
// Rate Limiting
// ═══════════════════════════════════════════════════════════════

const rateLimitMap: Record<string, { count: number; resetAt: number }> = {};

function checkApiRateLimit(key: string, maxRequests: number = 100, windowMs: number = 60_000): boolean {
  const now = Date.now();
  const entry = rateLimitMap[key];

  if (!entry || now > entry.resetAt) {
    rateLimitMap[key] = { count: 1, resetAt: now + windowMs };
    return true;
  }

  if (entry.count >= maxRequests) return false;
  entry.count++;
  return true;
}

interface RestRateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
  unavailable: boolean;
}

async function checkDistributedLimit(key: string, maxRequests: number, windowMs: number): Promise<RestRateLimitDecision> {
  try {
    const decision = await reserveApiRateLimit({
      namespace: 'sari-rest',
      identity: key,
      maxRequests,
      windowMs,
    });
    return { allowed: decision.allowed, retryAfterMs: decision.retryAfterMs, unavailable: false };
  } catch {
    console.error('[SariAPI] Distributed rate-limit storage unavailable');
    return { allowed: false, retryAfterMs: 0, unavailable: true };
  }
}

function checkProvisionLimit(key: string): Promise<RestRateLimitDecision> {
  return checkDistributedLimit(`provision:${key}`, 5, 3600_000); // 5 per hour
}

function checkSyncLimit(key: string): Promise<RestRateLimitDecision> {
  return checkDistributedLimit(`sync:${key}`, 10, 60_000); // 10 per minute
}

function respondToDistributedLimit(
  res: Response,
  decision: RestRateLimitDecision,
  error: string,
  errorAr: string,
): Response | null {
  if (decision.allowed) return null;
  if (decision.unavailable) {
    return res.status(503).json({
      error: 'API temporarily unavailable',
      errorAr: 'واجهة API غير متاحة مؤقتًا',
    });
  }
  const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1_000));
  res.setHeader('Retry-After', retryAfter);
  return res.status(429).json({ error, errorAr, retryAfter });
}

// Validate email format
function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Validate domain format
function isValidDomain(domain: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(domain) && domain.length <= 255;
}

// PEN-SYNC-23: Strip HTML tags — handles unclosed tags to prevent XSS bypass
function stripHtml(str: string): string {
  return str.replace(/<[^>]*>?/g, '').trim();
}

// Valid action types
const VALID_ACTION_TYPES = ['enrollment', 'payment', 'inquiry'] as const;

// Cleanup stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const key of Object.keys(rateLimitMap)) {
    if (rateLimitMap[key].resetAt < now) delete rateLimitMap[key];
  }
}, 300_000);

// ═══════════════════════════════════════════════════════════════
// Platform Key Validation (M2M — Byaan ↔ Sari)
// ═══════════════════════════════════════════════════════════════

/**
 * Platform keys are secrets shared between Sari and partner platforms.
 * Sources: 1) DB table (admin-managed), 2) env fallback
 * Format: sari_platform_{platformName}_{secret}
 */
const PLATFORM_KEYS: Record<string, string> = {};

// Load from env as fallback
if (process.env.BYAAN_PLATFORM_KEY) {
  PLATFORM_KEYS['byaan'] = process.env.BYAAN_PLATFORM_KEY;
}

async function ensurePlatformKeysTable() {
  await assertRuntimeSchema('platform API keys', [{ table: 'sari_platform_keys' }]);
  await loadPlatformKeysFromDb();
}

async function loadPlatformKeysFromDb() {
  try {
    const pool = await getPool();
    if (!pool) return;
    const [rows] = await pool.execute(
      `SELECT platform, key_value FROM sari_platform_keys WHERE is_active = 1`
    );
    for (const row of rows as any[]) {
      PLATFORM_KEYS[row.platform] = decryptSecret(row.key_value);
    }
  } catch (e) { /* table may not exist yet */ }
}

// Load DB keys on startup (deferred)
setTimeout(() => loadPlatformKeysFromDb(), 3000);

/** Admin: Set/update a platform key */
export async function setPlatformKey(platform: string, keyValue: string, label: string = ''): Promise<void> {
  await ensurePlatformKeysTable();
  const pool = await getPool();
  if (!pool) throw new Error('DB unavailable');

  try {
    // MySQL 8.0.20+ compatible — avoid deprecated VALUES() in ON DUPLICATE KEY UPDATE
    await pool.execute(
      `INSERT INTO sari_platform_keys (platform, key_value, label, is_active) VALUES (?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE key_value = ?, label = ?, is_active = 1, updated_at = NOW()`,
      [platform, encryptSecret(keyValue), label, encryptSecret(keyValue), label]
    );
  } catch (e: any) {
    console.error('[SariAPI] setPlatformKey failed:', e?.message || e);
    throw new Error('فشل حفظ مفتاح المنصة في قاعدة البيانات');
  }
  // Update in-memory cache
  PLATFORM_KEYS[platform] = keyValue;
}

/** Admin: Get all platform keys */
export async function getPlatformKeys(): Promise<Array<{ platform: string; keyPrefix: string; label: string; createdAt: string }>> {
  await ensurePlatformKeysTable();
  const pool = await getPool();
  if (!pool) return [];

  const [rows] = await pool.execute(
    `SELECT platform, key_value, label, created_at FROM sari_platform_keys WHERE is_active = 1`
  );
  // PEN-SYNC-24: Reduce key exposure — show only platform prefix, not secret chars
  return (rows as any[]).map(r => ({
    platform: r.platform,
    keyPrefix: decryptSecret(r.key_value).substring(0, 12) + '••••••••••••',
    label: r.label || '',
    createdAt: r.created_at,
  }));
}

/** Admin: Delete a platform key */
export async function deletePlatformKey(platform: string): Promise<void> {
  await ensurePlatformKeysTable();
  const pool = await getPool();
  if (!pool) return;

  await pool.execute(
    `UPDATE sari_platform_keys SET is_active = 0 WHERE platform = ?`,
    [platform]
  );
  delete PLATFORM_KEYS[platform];
}

/** Generate a new platform key value */
export function generatePlatformKeyValue(platform: string): string {
  return `sari_platform_${platform}_${crypto.randomBytes(32).toString('hex')}`;
}

function validatePlatformKey(key: string): { platform: string } | null {
  for (const [platform, secret] of Object.entries(PLATFORM_KEYS)) {
    // PEN-R3-04: Use timing-safe comparison to prevent timing attacks
    if (key.length === secret.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(secret))) {
      return { platform };
    }
  }
  return null;
}

/** Platform auth middleware — validates X-Platform-Key header */
async function platformAuthMiddleware(req: PlatformRequest, res: Response, next: NextFunction) {
  const platformKey = req.headers['x-platform-key'] as string;
  if (!platformKey) {
    return res.status(401).json({
      error: 'Platform key required',
      errorAr: 'مفتاح المنصة مطلوب',
      hint: 'Add header: X-Platform-Key: sari_platform_byaan_xxxxx',
    });
  }

  const networkIdentity = String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 64);
  // A cheap per-network pre-auth shield bounds invalid-key floods without
  // allocating one memory bucket for every attacker-controlled credential.
  if (!checkApiRateLimit(`platform_pre_${privacyHashExact(networkIdentity)}`, 300, 60_000)) {
    return res.status(429).json({ error: 'Platform rate limit exceeded', errorAr: 'تجاوزت حد طلبات المنصة' });
  }

  const result = validatePlatformKey(platformKey);
  if (!result) {
    return res.status(401).json({ error: 'Invalid platform key', errorAr: 'مفتاح المنصة غير صالح' });
  }

  req.platform = result.platform;
  req.tenantDomain = req.body?.tenantDomain || req.headers['x-tenant-domain'] as string;
  try {
    const decision = await reserveApiRateLimit({
      namespace: 'platform-global',
      // Bind the durable global budget to the authenticated full credential.
      // tenantDomain is caller-controlled until the route resolves ownership.
      identity: `${result.platform}:${privacyHashExact(platformKey)}`,
      maxRequests: 30,
      windowMs: 60_000,
    });
    if (!decision.allowed) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil(decision.retryAfterMs / 1_000)));
      return res.status(429).json({ error: 'Platform rate limit exceeded', errorAr: 'تجاوزت حد طلبات المنصة' });
    }
  } catch {
    console.error('[SariAPI] Platform rate-limit storage unavailable');
    return res.status(503).json({ error: 'Platform API temporarily unavailable', errorAr: 'واجهة المنصة غير متاحة مؤقتًا' });
  }
  next();
}

// ═══════════════════════════════════════════════════════════════
// Middleware
// ═══════════════════════════════════════════════════════════════

/** Auth middleware — validates API key from Authorization header */
async function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'Unauthorized',
      errorAr: 'مفتاح API مطلوب',
      hint: 'Add header: Authorization: Bearer sari_sk_xxxxx',
    });
  }

  const key = authHeader.substring(7);
  if (!key.startsWith('sari_sk_')) {
    return res.status(401).json({ error: 'Invalid API key format', errorAr: 'تنسيق مفتاح API غير صالح' });
  }

  const networkIdentity = String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 64);
  if (!checkApiRateLimit(`api_pre_${privacyHashExact(networkIdentity)}`, 300, 60_000)) {
    return res.status(429).json({
      error: 'Rate limit exceeded',
      errorAr: 'تجاوزت الحد الأقصى للطلبات (100/دقيقة)',
      retryAfter: 60,
    });
  }

  const result = await validateApiKey(key);
  if (!result) {
    return res.status(401).json({ error: 'Invalid or expired API key', errorAr: 'مفتاح API غير صالح أو منتهي' });
  }

  try {
    const decision = await reserveApiRateLimit({
      namespace: 'merchant-global',
      identity: String(result.keyId),
      maxRequests: 100,
      windowMs: 60_000,
    });
    if (!decision.allowed) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil(decision.retryAfterMs / 1_000)));
      return res.status(429).json({
        error: 'Rate limit exceeded',
        errorAr: 'تجاوزت الحد الأقصى للطلبات (100/دقيقة)',
        retryAfter: Math.max(1, Math.ceil(decision.retryAfterMs / 1_000)),
      });
    }
  } catch {
    console.error('[SariAPI] Merchant rate-limit storage unavailable');
    return res.status(503).json({ error: 'API temporarily unavailable', errorAr: 'واجهة API غير متاحة مؤقتًا' });
  }

  req.merchant = result.merchant;
  req.apiKeyId = result.keyId;
  req.apiKeyHash = result.keyHash;
  req.apiKeyScopes = result.scopes;
  next();
}

function apiKeyPermissionMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const required = requiredApiKeyScope(req.method, req.path);
  if (!required || !hasApiKeyScope(req.apiKeyScopes || [], required)) {
    return res.status(403).json({
      error: 'API key does not have permission for this operation',
      errorAr: 'مفتاح API لا يملك صلاحية هذه العملية',
      code: 'insufficient_scope',
    });
  }
  next();
}

// ═══════════════════════════════════════════════════════════════
// Router
// ═══════════════════════════════════════════════════════════════

export const sariApiRouter = express.Router();
export const sariPlatformRouter = express.Router();

async function byaanTenantSignatureMiddleware(req: PlatformRequest, res: Response, next: NextFunction) {
  // Provisioning and connection lookup are authenticated by the rotated platform
  // key. Every tenant-scoped read/write additionally requires its per-tenant HMAC.
  if (req.path === '/provision' || req.path === '/verify') return next();
  if (req.platform !== 'byaan' || !req.tenantDomain) {
    return res.status(401).json({ error: 'Tenant authentication required', errorAr: 'مصادقة التيننت مطلوبة' });
  }

  try {
    const pool = await getPool();
    if (!pool) return res.status(503).json({ error: 'Database unavailable' });
    const [rows] = await pool.execute(
      `SELECT m.*, bc.webhook_secret
       FROM merchants m INNER JOIN byaan_connections bc ON bc.merchant_id = m.id
       INNER JOIN users owner ON owner.id = m.userId
       WHERE bc.tenant_domain = ? AND bc.is_active = 1 AND bc.verified_at IS NOT NULL
         AND m.status = 'active' AND owner.account_status = 'active' LIMIT 1`,
      [String(req.tenantDomain).trim().toLowerCase().replace(/\.$/, '')]
    );
    const tenant = (rows as any[])?.[0];
    if (!tenant) return res.status(404).json({ error: 'Verified tenant not found', errorAr: 'التيننت الموثق غير موجود' });

    const rawBody = req.rawBody || (req.method === 'GET' ? Buffer.alloc(0) : null);
    if (!rawBody) return res.status(500).json({ error: 'Raw request body unavailable' });
    const verification = verifyByaanSignedRequest({
      headers: {
        timestamp: req.headers['x-sari-timestamp'] as string | undefined,
        deliveryId: req.headers['x-sari-delivery-id'] as string | undefined,
        signature: req.headers['x-sari-signature'] as string | undefined,
        version: req.headers['x-sari-signature-version'] as string | undefined,
      },
      method: req.method,
      path: req.originalUrl,
      tenantDomain: String(req.tenantDomain),
      rawBody,
      secret: decryptSecret(tenant.webhook_secret) || '',
    });
    if (!verification.ok) {
      return res.status(401).json({ error: `Invalid tenant signature: ${verification.code}`, errorAr: 'توقيع التيننت غير صالح' });
    }

    try {
      await pool.execute(
        `INSERT INTO byaan_webhook_receipts (merchant_id, delivery_id, request_path, payload_hash)
         VALUES (?, ?, ?, ?)`,
        [tenant.id, verification.deliveryId, req.path.slice(0, 255), verification.payloadHash]
      );
    } catch (error: any) {
      if (error?.code === 'ER_DUP_ENTRY') {
        // A replay is not proof that the original business operation completed.
        // Report the conflict explicitly instead of returning a false success.
        return res.status(409).json({ error: 'Duplicate delivery', duplicate: true });
      }
      throw error;
    }

    // Even a 5xx can follow a committed effect. Preserve the delivery claim;
    // a retry is a conflict requiring reconciliation, never permission to rerun.

    const { webhook_secret: _secret, ...merchant } = tenant;
    req.tenantMerchant = merchant;
    next();
  } catch (error) {
    console.error('[SariAPI] Tenant signature verification failed');
    return res.status(500).json({ error: 'Tenant authentication failed', errorAr: 'فشلت مصادقة التيننت' });
  }
}

// Apply auth to merchant routes
sariApiRouter.use(authMiddleware);
sariApiRouter.use(apiKeyPermissionMiddleware);

// Apply platform auth to platform routes
sariPlatformRouter.use(platformAuthMiddleware);
sariPlatformRouter.use(byaanTenantSignatureMiddleware);

// Signed tenant scope is established above; request bodies cannot select a merchant.
sariPlatformRouter.get('/merchant/crm/capabilities', async (req: PlatformRequest, res: Response) => {
  if (!req.tenantMerchant) return merchantNotFound(res);
  try { return res.json(await (await import('../integrations/byaan-crm-bridge')).crmCapabilities(req.tenantMerchant.id)); }
  catch { return res.status(503).json({ error: 'crm_bridge_unavailable' }); }
});
sariPlatformRouter.put('/merchant/crm/bridge', async (req: PlatformRequest, res: Response) => {
  if (!req.tenantMerchant) return merchantNotFound(res);
  try { return res.json(await (await import('../integrations/byaan-crm-bridge')).configureCrmBridge(req.tenantMerchant.id, req.body)); }
  catch { return res.status(409).json({ error: 'crm_bridge_changed' }); }
});
sariPlatformRouter.post('/merchant/crm/command', async (req: PlatformRequest, res: Response) => {
  if (!req.tenantMerchant) return merchantNotFound(res);
  try { return res.json(await (await import('../integrations/byaan-crm-bridge')).executeCrmCommand(req.tenantMerchant.id, req.body)); }
  catch { return res.status(409).json({ error: 'crm_command_changed' }); }
});
sariPlatformRouter.post('/merchant/crm/result', async (req: PlatformRequest, res: Response) => {
  if (!req.tenantMerchant) return merchantNotFound(res);
  try { return res.json(await (await import('../integrations/byaan-crm-bridge')).acceptCrmPurchaseResult(req.tenantMerchant.id, req.body)); }
  catch { return res.status(409).json({ error: 'crm_result_changed' }); }
});
sariPlatformRouter.post('/merchant/crm/reply', async (req: PlatformRequest, res: Response) => {
  if (!req.tenantMerchant) return merchantNotFound(res);
  try { return res.json(await (await import('../integrations/byaan-crm-reply')).enqueueCrmReply(req.tenantMerchant.id, req.body)); }
  catch { return res.status(409).json({ error: 'crm_reply_changed' }); }
});

// ── GET /api/v1/me — Merchant info ──────────────────────────
sariApiRouter.get('/me', (req: AuthenticatedRequest, res: Response) => {
  const m = req.merchant;
  res.json({
    id: m.id,
    businessName: m.businessName,
    industry: m.industry,
    city: m.city,
    website: m.website,
    phone: m.phone,
    currency: m.currency,
    autoReplyEnabled: m.autoReplyEnabled,
    createdAt: m.createdAt,
    apiPermissions: req.apiKeyScopes,
  });
});

// ── GET /api/v1/brain/sources — Knowledge sources overview ──
sariApiRouter.get('/brain/sources', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const overview = await getApiKnowledgeOverview(req.merchant.id);
    const sources: any[] = [];

    if (overview.document) sources.push({ type: 'document', ...overview.document });
    if (overview.products > 0) sources.push({ type: 'products', count: overview.products });
    if (overview.faqs > 0) {
      sources.push({
        type: 'faqs',
        count: overview.faqs,
        activeCount: overview.enabledFaqs,
        usableCount: overview.usableFaqs,
      });
    }

    res.json({ sources });
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch sources', errorAr: 'فشل جلب مصادر المعرفة' });
  }
});

// ── POST /api/v1/brain/test — Test Sari with a question ─────
sariApiRouter.post('/brain/test', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'question is required (1-500 chars)', errorAr: 'السؤال مطلوب (1-500 حرف)' });
  }
  const body = req.body as Record<string, unknown>;
  if (Object.keys(body).length !== 1 || !Object.prototype.hasOwnProperty.call(body, 'question')) {
    return res.status(400).json({ error: 'Only question is allowed', errorAr: 'يسمح بحقل السؤال فقط' });
  }
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(question)) {
    return res.status(400).json({ error: 'question is required (1-500 chars)', errorAr: 'السؤال مطلوب (1-500 حرف)' });
  }

  const limitResponse = respondToDistributedLimit(
    res,
    await checkDistributedLimit(`brain_test:${req.apiKeyId || 'unknown'}`, 10, 60_000),
    'Brain test rate limit exceeded (10/min)',
    'تجاوزت حد اختبار المساعد (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  try {
    const { chatWithSari } = await import('../ai/sari-personality');
    const answer = await chatWithSari({
      merchantId: req.merchant.id,
      customerPhone: 'api-test',
      customerName: 'API Test',
      message: question,
    });
    res.json({ question, answer });
  } catch (e) {
    res.status(500).json({ error: 'Test failed', errorAr: 'فشل الاختبار' });
  }
});

// ── GET /api/v1/products — List products ────────────────────
sariApiRouter.get('/products', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const pagination = normalizeApiListPagination(req.query);
    const result = await listApiProducts(req.merchant.id, pagination);
    res.json({ ...result, ...pagination });
  } catch (e) {
    if ((e as Error)?.name === 'ApiReadModelValidationError') {
      return res.status(400).json({ error: 'Invalid pagination query', errorAr: 'معاملات الصفحات غير صالحة' });
    }
    res.status(500).json({ error: 'Failed to fetch products', errorAr: 'فشل جلب المنتجات' });
  }
});

// ── POST /api/v1/sync/products — Bulk sync products ─────────
sariApiRouter.post('/sync/products', async (req: AuthenticatedRequest, res: Response) => {
  // PEN-R2-02: Sync-specific rate limit for products
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`sync_p_${req.apiKeyId || 'unknown'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const { products, mode: rawMode } = req.body ?? {};
  if (rawMode !== undefined && rawMode !== 'append' && rawMode !== 'replace') {
    return res.status(400).json({ error: 'mode must be append or replace', errorAr: 'يجب أن يكون الوضع append أو replace' });
  }
  const mode = rawMode === 'replace' ? 'replace' : 'append';
  if (!Array.isArray(products)) {
    return res.status(400).json({ error: 'products array is required', errorAr: 'مصفوفة المنتجات مطلوبة' });
  }
  if (products.length > 500) {
    return res.status(400).json({ error: 'Max 500 products per sync', errorAr: 'الحد الأقصى 500 منتج' });
  }

  try {
    const merchantId = req.merchant.id;
    const [{ syncExternalProducts }, { logBrainActivity }] = await Promise.all([
      import('../integrations/product-source-sync'),
      import('../routers-sari-brain'),
    ]);
    const source = req.merchant.integrationSource === 'byaan' ? 'byaan' : 'api';
    const result = await syncExternalProducts(merchantId, products, mode, source);

    const telemetry = await Promise.allSettled([
      logBrainActivity(
        merchantId,
        'products_imported',
        `API Sync: ${result.created} جديد، ${result.updated} محدّث، ${result.archived} مؤرشف (${mode})`,
        { ...result, mode, source },
      ),
    ]);
    if (telemetry.some((entry) => entry.status === 'rejected')) {
      console.warn('[SariAPI] API product sync committed but telemetry update failed');
    }

    res.json({ success: true, ...result, mode });
  } catch (e) {
    if ((e as Error)?.name === 'ProductSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid product sync entry',
        errorAr: 'تحتوي دفعة المنتجات على عنصر غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Product sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت المزامنة' });
  }
});

// ── GET /api/v1/faqs — List FAQs ────────────────────────────
sariApiRouter.get('/faqs', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const pagination = normalizeApiListPagination(req.query);
    const result = await listApiFaqs(req.merchant.id, pagination);
    res.json({ ...result, ...pagination });
  } catch (e) {
    if ((e as Error)?.name === 'ApiReadModelValidationError') {
      return res.status(400).json({ error: 'Invalid pagination query', errorAr: 'معاملات الصفحات غير صالحة' });
    }
    res.status(500).json({ error: 'Failed to fetch FAQs', errorAr: 'فشل جلب الأسئلة الشائعة' });
  }
});

// ── POST /api/v1/sync/faqs — Bulk sync FAQs ─────────────────
sariApiRouter.post('/sync/faqs', async (req: AuthenticatedRequest, res: Response) => {
  const { faqs, mode: rawMode } = req.body ?? {};
  if (rawMode !== undefined && rawMode !== 'append' && rawMode !== 'replace') {
    return res.status(400).json({ error: 'mode must be append or replace', errorAr: 'يجب أن يكون الوضع append أو replace' });
  }
  const mode = rawMode === 'replace' ? 'replace' : 'append';
  if (!Array.isArray(faqs)) {
    return res.status(400).json({ error: 'faqs array is required', errorAr: 'مصفوفة الأسئلة مطلوبة' });
  }
  if (faqs.length > 50) {
    return res.status(400).json({ error: 'Max 50 FAQs per sync', errorAr: 'الحد الأقصى 50 سؤال' });
  }

  try {
    const merchantId = req.merchant.id;
    const [{ syncApiFaqs }, { logBrainActivity }] = await Promise.all([
      import('../integrations/api-faq-sync'),
      import('../routers-sari-brain'),
    ]);
    const result = await syncApiFaqs(merchantId, faqs, mode);
    const telemetry = await Promise.allSettled([
      logBrainActivity(
        merchantId,
        'faq_created',
        `API Sync: ${result.created} جديد، ${result.updated} محدّث، ${result.archived} مؤرشف (${mode})`,
        { ...result, mode, source: 'api' },
      ),
    ]);
    if (telemetry.some((entry) => entry.status === 'rejected')) {
      console.warn('[SariAPI] API FAQ sync committed but telemetry update failed');
    }

    res.json({ success: true, ...result, mode });
  } catch (e) {
    if ((e as Error)?.name === 'ApiFaqSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid FAQ sync entry',
        errorAr: 'تحتوي دفعة الأسئلة على عنصر غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] FAQ sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت المزامنة' });
  }
});

// ── POST /api/v1/brain/reset — Reset API-managed knowledge ──
sariApiRouter.post('/brain/reset', async (req: AuthenticatedRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkDistributedLimit(`brain_reset:${req.apiKeyId || 'unknown'}`, 3, 3600_000),
    'Brain reset rate limit exceeded (3/hour)',
    'تجاوزت حد إعادة الضبط (3/ساعة)',
  );
  if (limitResponse) return limitResponse;

  try {
    const merchantId = req.merchant.id;
    const [{ resetApiManagedKnowledge }, { apiProductSourceForMerchant }, { logBrainActivity }, knowledgeDb] = await Promise.all([
      import('../integrations/api-brain-reset'),
      import('../integrations/api-brain-reset-core'),
      import('../routers-sari-brain'),
      import('../db/knowledge'),
    ]);
    const productSource = apiProductSourceForMerchant(req.merchant.integrationSource);
    const result = await resetApiManagedKnowledge(merchantId, req.body, productSource);

    const sideEffects = await Promise.allSettled([
      logBrainActivity(
        merchantId,
        'brain_reset',
        `API Reset: ${result.deleted.products} منتجات، ${result.deleted.faqs} أسئلة`,
        { ...result, types: req.body.types },
      ),
      knowledgeDb.invalidateCache(merchantId),
    ]);
    if (sideEffects.some(entry => entry.status === 'rejected')) {
      console.warn('[SariAPI] API brain reset committed but cache/activity update failed');
    }

    res.json({ success: true, ...result });
  } catch (e) {
    if ((e as Error)?.name === 'ApiBrainResetValidationError') {
      return res.status(422).json({
        error: 'Explicit products/faqs selection and reset confirmation are required',
        errorAr: 'يلزم تحديد المنتجات أو الأسئلة صراحة وإرسال تأكيد إعادة الضبط',
      });
    }
    console.error('[SariAPI] Reset failed:', e);
    res.status(500).json({ error: 'Reset failed', errorAr: 'فشل إعادة الضبط' });
  }
});

// ── GET /api/v1/conversations — Conversation summaries ──────
sariApiRouter.get('/conversations', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const pagination = normalizeApiListPagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const result = await listApiConversations(req.merchant.id, pagination);
    res.json({ ...result, ...pagination });
  } catch (e) {
    if ((e as Error)?.name === 'ApiReadModelValidationError') {
      return res.status(400).json({ error: 'Invalid pagination query', errorAr: 'معاملات الصفحات غير صالحة' });
    }
    res.status(500).json({ error: 'Failed to fetch conversations', errorAr: 'فشل جلب المحادثات' });
  }
});

// ── GET /api/v1/stats — Dashboard statistics ────────────────
sariApiRouter.get('/stats', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const overview = await getApiKnowledgeOverview(req.merchant.id);

    res.json({
      products: overview.products,
      conversations: overview.conversations,
      faqs: overview.faqs,
      enabledFaqs: overview.enabledFaqs,
      usableFaqs: overview.usableFaqs,
      hasDocument: overview.document !== null,
      documentStatus: overview.document?.status ?? null,
    });
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch stats', errorAr: 'فشل جلب الإحصائيات' });
  }
});

// ════════════════════════════════════════════════════════════════
// Byaan Integration — Platform-Authenticated Endpoints
// (Uses X-Platform-Key, NOT merchant API key)
// ════════════════════════════════════════════════════════════════

// ── POST /api/v1/platform/provision — Auto-create merchant account ──
sariPlatformRouter.post('/provision', async (req: PlatformRequest, res: Response) => {
  // Platform credentials are fingerprinted in limiter keys; prefixes can collide.
  const platformKey = String(req.headers['x-platform-key'] || 'unknown');
  const limitResponse = respondToDistributedLimit(
    res,
    await checkProvisionLimit(privacyHashExact(platformKey)),
    'Provision rate limit exceeded (5/hour)',
    'تجاوزت حد إنشاء الحسابات (5/ساعة)',
  );
  if (limitResponse) return limitResponse;

  const {
    name,
    email,
    password,
    businessName,
    phone,
    tenantDomain,
    callbackUrl,
    webhookSecret,
    acceptedTerms,
    acceptedPrivacy,
    marketingConsent = false,
  } = req.body;
  const source = String(req.platform || '').trim().toLowerCase();
  const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();

  if (!/^[a-z0-9_-]{2,20}$/.test(source)) {
    return res.status(403).json({ error: 'Unsupported platform identity', errorAr: 'هوية المنصة غير مدعومة' });
  }

  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    return res.status(400).json({
      error: 'A valid Idempotency-Key header (16-128 characters) is required',
      errorAr: 'ترويسة Idempotency-Key صالحة بطول 16-128 حرفاً مطلوبة',
    });
  }

  if (!email || !password || !businessName || !phone || !name) {
    return res.status(400).json({
      error: 'name, email, password, businessName, and phone are required',
      errorAr: 'الاسم والإيميل وكلمة المرور واسم النشاط ورقم الجوال مطلوبة',
    });
  }
  if (acceptedTerms !== true || acceptedPrivacy !== true) {
    return res.status(400).json({
      error: 'Explicit terms and privacy acceptance is required',
      errorAr: 'الموافقة الصريحة على الشروط وسياسة الخصوصية مطلوبة',
    });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  if (normalizedEmail.length > 320 || !isValidEmail(normalizedEmail)) {
    return res.status(400).json({ error: 'Invalid email format', errorAr: 'تنسيق الإيميل غير صالح' });
  }

  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    password.length > 128 ||
    !/[A-Z]/.test(password) ||
    !/[0-9]/.test(password)
  ) {
    return res.status(400).json({
      error: 'Password must be 8-128 characters and include an uppercase letter and a number',
      errorAr: 'كلمة المرور يجب أن تكون 8-128 حرفاً وتحتوي حرفاً كبيراً ورقماً',
    });
  }

  const safeName = stripHtml(String(name)).slice(0, 120);
  const safeBusinessName = stripHtml(String(businessName)).slice(0, 255);
  const safePhone = stripHtml(String(phone)).replace(/[^0-9+]/g, '').slice(0, 20);
  if (safeName.length < 2 || safeBusinessName.length < 2 || !/^\+?[0-9]{9,20}$/.test(safePhone)) {
    return res.status(400).json({ error: 'Invalid account profile', errorAr: 'بيانات الحساب غير صالحة' });
  }

  if (source === 'byaan' && (!tenantDomain || !webhookSecret)) {
    return res.status(400).json({
      error: 'tenantDomain and a signing secret are required for Byaan',
      errorAr: 'نطاق بيان وسر توقيع مطلوبان لإكمال الربط',
    });
  }
  if (tenantDomain && !isValidDomain(stripHtml(String(tenantDomain)))) {
    return res.status(400).json({ error: 'Invalid tenantDomain format', errorAr: 'تنسيق نطاق التيننت غير صالح' });
  }

  let cleanDomain: string | undefined;
  let apiBaseUrl: string | undefined;
  const signingSecret = webhookSecret ? String(webhookSecret).trim() : undefined;
  try {
    if (tenantDomain) {
      cleanDomain = normalizeByaanTenantDomain(stripHtml(String(tenantDomain)));
      apiBaseUrl = normalizeByaanApiBaseUrl(
        cleanDomain,
        callbackUrl ? stripHtml(String(callbackUrl)) : undefined,
      );
    }
    if (source === 'byaan' && (!signingSecret || signingSecret.length < 32)) {
      throw new Error('invalid signing secret');
    }
  } catch {
    return res.status(400).json({
      error: 'Invalid Byaan connection settings',
      errorAr: 'إعدادات اتصال بيان غير صالحة',
    });
  }

  const provisionIdempotencyHash = privacyHashExact(`${source}\0${idempotencyKey}`);
  const provisionPayloadHash = privacyHashExact(JSON.stringify({
    source,
    name: safeName,
    email: normalizedEmail,
    password,
    businessName: safeBusinessName,
    phone: safePhone,
    tenantDomain: cleanDomain || null,
    callbackUrl: apiBaseUrl || null,
    webhookSecret: signingSecret || null,
    acceptedTerms: true,
    acceptedPrivacy: true,
    marketingConsent: marketingConsent === true,
  }));

  let provisionLockConnection: any = null;
  let provisionLockAcquired = false;
  const provisionLockName = `sari:provision:${provisionIdempotencyHash.slice(0, 48)}`;
  try {
    const lockPool = await getPool();
    if (!lockPool) throw new Error('DB unavailable');
    provisionLockConnection = await lockPool.getConnection();
    const [lockRows] = await provisionLockConnection.execute(
      'SELECT GET_LOCK(?, 5) AS acquired',
      [provisionLockName],
    );
    provisionLockAcquired = Number((lockRows as any[])?.[0]?.acquired) === 1;
    if (!provisionLockAcquired) {
      return res.status(409).json({
        error: 'Provisioning with this idempotency key is already in progress',
        errorAr: 'تجهيز الحساب بهذا المفتاح قيد التنفيذ حالياً',
      });
    }

    const bcrypt = await import('bcryptjs');
    const hashedPassword = await bcrypt.hash(password, 10);
    const requestIp = String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 45);
    let merchantId: number;
    let userId: number;
    let accountCreated = true;
    try {
      const registration = await registerMerchantAccount({
        name: safeName,
        email: normalizedEmail,
        passwordHash: hashedPassword,
        businessName: safeBusinessName,
        phone: safePhone,
        acceptedTerms: true,
        acceptedPrivacy: true,
        marketingConsent: marketingConsent === true,
        ipAddress: requestIp,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
        registrationSource: source === 'byaan' ? 'byaan_provision' : 'platform_provision',
        merchantStatus: 'active',
        platformType: source === 'byaan' ? 'byaan' : 'custom',
        integrationSource: source,
        provisionIdempotencyHash,
        provisionPayloadHash,
        provisionTenantDomain: cleanDomain || null,
      });
      merchantId = registration.merchantId;
      userId = registration.user.id;
    } catch (error: any) {
      if (!['EMAIL_ALREADY_REGISTERED', 'PROVISION_IDEMPOTENCY_CONFLICT'].includes(error?.message)) {
        throw error;
      }
      const pool = await getPool();
      if (!pool) throw new Error('DB unavailable');
      const [rows] = await pool.execute(
        `SELECT u.id AS userId, m.id AS merchantId
           FROM users u
           INNER JOIN merchants m ON m.userId = u.id AND m.integration_source = ?
             AND m.provision_idempotency_hash = ? AND m.provision_payload_hash = ?
           INNER JOIN merchant_members mm ON mm.user_id = u.id AND mm.merchant_id = m.id
             AND mm.role = 'owner' AND mm.is_active = 1
           INNER JOIN merchant_subscriptions ms ON ms.merchant_id = m.id
          WHERE u.email = ? AND u.account_status = 'active'
            AND (? IS NULL OR EXISTS (
              SELECT 1 FROM byaan_connections bc
               WHERE bc.merchant_id = m.id AND bc.tenant_domain = ?
            ))
          LIMIT 1`,
        [
          source,
          provisionIdempotencyHash,
          provisionPayloadHash,
          normalizedEmail,
          cleanDomain || null,
          cleanDomain || null,
        ],
      );
      const canonicalAccount = (rows as any[])?.[0];
      if (!canonicalAccount) throw error;
      merchantId = Number(canonicalAccount.merchantId);
      userId = Number(canonicalAccount.userId);
      accountCreated = false;
    }

    let connectionStatus: 'not_applicable' | 'pending_verification' | 'active' = 'not_applicable';
    if (source === 'byaan' && cleanDomain && signingSecret) {
      const pool = await getPool();
      if (!pool) throw new Error('DB unavailable');
      const [existingConnections] = await pool.execute(
        `SELECT is_active, verified_at FROM byaan_connections
          WHERE merchant_id = ? AND tenant_domain = ? LIMIT 1`,
        [merchantId, cleanDomain],
      );
      const existingConnection = (existingConnections as any[])?.[0];
      if (!accountCreated && existingConnection?.is_active && existingConnection?.verified_at) {
        connectionStatus = 'active';
      } else {
        const { createByaanConnection } = await import('../integrations/byaan');
        const connection = await createByaanConnection(merchantId, cleanDomain, {}, apiBaseUrl, signingSecret);
        if (!connection) throw new Error('BYAAN_CONNECTION_CREATE_FAILED');
        connectionStatus = connection.is_active && connection.verified_at ? 'active' : 'pending_verification';
      }
    }

    let verificationEmailSent = false;
    try {
      verificationEmailSent = (await deliverEmailVerification({
        userId,
        email: normalizedEmail,
        ipAddress: requestIp,
      })).delivered;
    } catch {
      console.error('[SariAPI] Provision verification email failed', { source });
    }

    try {
      const { logBrainActivity } = await import('../routers-sari-brain');
      await logBrainActivity(merchantId, 'settings_changed', `حساب جديد عبر ${source}`, { source });
    } catch { /* audit activity is non-critical */ }

    console.log('[SariAPI] Provision completed', { merchantId, source, connectionStatus });
    res.status(connectionStatus === 'pending_verification' ? 202 : 201).json({
      success: true,
      created: accountCreated,
      email: normalizedEmail,
      loginUrl: buildPublicUrl('/login'),
      dashboardUrl: buildPublicUrl('/merchant/whatsapp-setup'),
      message: 'Account provisioned successfully',
      messageAr: 'تم تجهيز الحساب بنجاح',
      platform: source,
      connectionStatus,
      verificationEmailSent,
    });
  } catch (error: any) {
    if (error?.message === 'EMAIL_ALREADY_REGISTERED') {
      return res.status(409).json({
        error: 'Account cannot be provisioned with these credentials',
        errorAr: 'تعذر تجهيز الحساب بهذه البيانات',
      });
    }
    if (error?.message === 'PROVISION_IDEMPOTENCY_CONFLICT') {
      return res.status(409).json({
        error: 'Idempotency key conflicts with a different provisioning request',
        errorAr: 'مفتاح التكرار مستخدم لطلب تجهيز مختلف',
      });
    }
    if (
      error?.message === 'PROVISION_TENANT_ALREADY_LINKED' ||
      error?.message === 'Byaan tenant domain is already linked to another merchant'
    ) {
      return res.status(409).json({ error: 'Tenant is already linked', errorAr: 'نطاق بيان مرتبط مسبقاً' });
    }
    console.error('[SariAPI] Provision failed', { source });
    return res.status(500).json({ error: 'Provision failed', errorAr: 'فشل إنشاء الحساب' });
  } finally {
    if (provisionLockConnection) {
      try {
        if (provisionLockAcquired) {
          await provisionLockConnection.execute('SELECT RELEASE_LOCK(?)', [provisionLockName]);
        }
      } catch {
        console.error('[SariAPI] Provision lock release failed', { source });
      } finally {
        provisionLockConnection.release();
      }
    }
  }
});

// ── POST /api/v1/platform/verify — Verify tenant connection ──
sariPlatformRouter.post('/verify', async (req: PlatformRequest, res: Response) => {
  const { tenantDomain, email } = req.body;
  if (!tenantDomain && !email) {
    return res.status(400).json({ error: 'tenantDomain or email required', errorAr: 'نطاق التيننت أو الإيميل مطلوب' });
  }

  try {
    const pool = await getPool();
    if (!pool) throw new Error('DB unavailable');

    let merchant = null;

    if (tenantDomain) {
      const [rows] = await pool.execute(
        `SELECT m.id, m.businessName, m.status, m.integration_source FROM merchants m 
         INNER JOIN byaan_connections bc ON bc.merchant_id = m.id 
         WHERE bc.tenant_domain = ? AND bc.is_active = 1 LIMIT 1`,
        [stripHtml(String(tenantDomain))]
      );
      merchant = (rows as any[])?.[0];
    } else if (email) {
      // @ts-ignore
      const [rows] = await pool.execute(
        `SELECT m.id, m.businessName, m.status, m.integration_source FROM merchants m 
         INNER JOIN users u ON u.id = m.userId 
         WHERE u.email = ? AND m.integration_source = ? LIMIT 1`,
        [String(email).toLowerCase().trim(), req.platform]
      );
      merchant = (rows as any[])?.[0];
    }

    res.json({
      connected: !!merchant,
      merchant: merchant ? {
        id: merchant.id,
        businessName: merchant.businessName,
        status: merchant.status,
      } : null,
    });
  } catch (e) {
    res.status(500).json({ error: 'Verification failed', errorAr: 'فشل التحقق' });
  }
});

// ════════════════════════════════════════════════════════════════
// Platform Helper — Resolve merchant from X-Tenant-Domain
// ════════════════════════════════════════════════════════════════

/**
 * Resolve a merchant from the tenantDomain header.
 * Used by all platform/merchant/* and platform/sync/* endpoints.
 * Returns merchant object or null if not found.
 */
async function resolveMerchantByDomain(tenantDomain: string | undefined): Promise<any | null> {
  if (!tenantDomain) return null;

  const cleanDomain = stripHtml(String(tenantDomain));
  if (!isValidDomain(cleanDomain)) return null;

  try {
    const pool = await getPool();
    if (!pool) return null;

    const [rows] = await pool.execute(
      `SELECT m.* FROM merchants m
       INNER JOIN byaan_connections bc ON bc.merchant_id = m.id
       WHERE bc.tenant_domain = ? AND bc.is_active = 1 AND bc.verified_at IS NOT NULL LIMIT 1`,
      [cleanDomain]
    );

    return (rows as any[])?.[0] || null;
  } catch (e) {
    console.error('[SariAPI] resolveMerchantByDomain failed:', e);
    return null;
  }
}

/** Standard 404 response when merchant not found for a domain */
function merchantNotFound(res: Response) {
  return res.status(404).json({
    error: 'Merchant not found for this domain',
    errorAr: 'لا يوجد تاجر مرتبط بهذا الدومين',
    hint: 'Ensure the merchant registered on sary.live and linked to this tenant domain',
  });
}

function respondToInstanceMutation(res: Response, result: RestInstanceMutationResult) {
  if (result.kind === 'not_found') {
    return res.status(404).json({ error: 'Instance not found', errorAr: 'الرقم غير موجود' });
  }
  if (result.kind === 'phone_conflict') {
    return res.status(409).json({
      error: 'Instance activation requires a verified phone transfer',
      errorAr: 'تفعيل الرقم يتطلب نقل ملكية موثقًا',
      code: 'VERIFIED_PHONE_TRANSFER_REQUIRED',
    });
  }
  if (result.kind === 'primary_requires_active') {
    return res.status(409).json({
      error: 'Only an active instance can be primary',
      errorAr: 'يجب أن يكون الرقم نشطًا ليصبح أساسيًا',
      code: 'PRIMARY_INSTANCE_MUST_BE_ACTIVE',
    });
  }
  return res.json({ success: true, instance: result.instance });
}

function respondToInstanceMutationError(res: Response, error: unknown) {
  if (error instanceof RestInstanceValidationError) {
    return res.status(400).json({ error: 'Invalid instance update', errorAr: 'تحديث الرقم غير صالح' });
  }
  if (error instanceof RestInstanceMutationBusyError) {
    res.setHeader('Retry-After', '1');
    return res.status(503).json({
      error: 'Instance update is temporarily busy',
      errorAr: 'تحديث الرقم مشغول مؤقتًا، أعد المحاولة',
      code: 'INSTANCE_UPDATE_BUSY',
    });
  }
  return null;
}

// ════════════════════════════════════════════════════════════════
// Platform Sync Endpoints — X-Platform-Key authenticated
// (Byaan sends data → Sari stores locally)
// ════════════════════════════════════════════════════════════════

// Staged snapshots keep every page invisible until an authenticated final acknowledgement.
sariPlatformRouter.post('/sync/snapshots/:resource', async (req: PlatformRequest, res: Response) => {
  if (!req.tenantMerchant) return merchantNotFound(res);
  const limited = respondToDistributedLimit(res, await checkSyncLimit('snapshot:' + req.tenantMerchant.id), 'Sync rate limit exceeded', 'تجاوزت حد المزامنة');
  if (limited) return limited;
  try {
    const { acceptByaanSnapshot } = await import('../integrations/byaan-sync-snapshot');
    return res.json(await acceptByaanSnapshot(req.tenantMerchant.id, String(req.tenantDomain), String(req.params.resource), req.body));
  } catch (error: any) {
    const status = error?.name === 'ProductSyncValidationError' || error?.name === 'ByaanSyncValidationError' ? 422 : [403,409,422,503].includes(error?.status) ? error.status : 503;
    return res.status(status).json({error: 'Snapshot not completed', errorAr: 'لم تكتمل المزامنة، راجع الدفعات ثم أعد المحاولة'});
  }
});

// ── POST /api/v1/platform/sync/products — Sync products via Platform Key ──
sariPlatformRouter.post('/sync/products', async (req: PlatformRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`platform_sync_p_${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  const { products, mode: rawMode } = req.body ?? {};
  if (rawMode !== undefined && rawMode !== 'append' && rawMode !== 'replace') {
    return res.status(400).json({ error: 'mode must be append or replace', errorAr: 'يجب أن يكون الوضع append أو replace' });
  }
  const mode = rawMode === 'replace' ? 'replace' : 'append';
  if (!Array.isArray(products)) {
    return res.status(400).json({ error: 'products array is required', errorAr: 'مصفوفة المنتجات مطلوبة' });
  }
  if (products.length > 500) {
    return res.status(400).json({ error: 'Max 500 products per sync', errorAr: 'الحد الأقصى 500 منتج' });
  }

  try {
    const merchantId = merchant.id;
    const [{ syncExternalProducts }, { updateByaanSyncStatus }, { logBrainActivity }] = await Promise.all([
      import('../integrations/product-source-sync'),
      import('../integrations/byaan'),
      import('../routers-sari-brain'),
    ]);
    const result = await syncExternalProducts(merchantId, products, mode, 'byaan');

    const telemetry = await Promise.allSettled([
      logBrainActivity(
        merchantId,
        'products_imported',
        `Platform Sync: ${result.created} جديد، ${result.updated} محدّث، ${result.archived} مؤرشف (${mode})`,
        { ...result, mode, source: 'platform' },
      ),
      updateByaanSyncStatus(merchantId, 'active'),
    ]);
    if (telemetry.some((entry) => entry.status === 'rejected')) {
      console.warn('[SariAPI] Platform product sync committed but telemetry update failed');
    }

    res.json({ success: true, ...result, mode });
  } catch (e) {
    if ((e as Error)?.name === 'ProductSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid product sync entry',
        errorAr: 'تحتوي دفعة المنتجات على عنصر غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Platform product sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت المزامنة' });
  }
});

// ── POST /api/v1/platform/sync/trainees — Sync trainees via Platform Key ──
sariPlatformRouter.post('/sync/trainees', async (req: PlatformRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`platform_sync_t_${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  const { trainees, mode: rawTraineeMode } = req.body ?? {};
  if (rawTraineeMode !== undefined && rawTraineeMode !== 'append' && rawTraineeMode !== 'replace') {
    return res.status(400).json({ error: 'mode must be append or replace', errorAr: 'يجب أن يكون الوضع append أو replace' });
  }
  const mode = rawTraineeMode === 'replace' ? 'replace' : 'append';
  if (!Array.isArray(trainees)) {
    return res.status(400).json({ error: 'trainees array is required', errorAr: 'مصفوفة المتدربين مطلوبة' });
  }
  if (trainees.length > 500) {
    return res.status(400).json({ error: 'Max 500 trainees per sync', errorAr: 'الحد الأقصى 500 متدرب' });
  }

  try {
    const [{ syncTrainees, updateByaanSyncStatus }, { logBrainActivity }] = await Promise.all([
      import('../integrations/byaan'),
      import('../routers-sari-brain'),
    ]);
    const result = await syncTrainees(merchant.id, trainees, mode);

    // Sync is already committed. Telemetry must not turn a successful write
    // into a false 500 response that causes the source to retry unnecessarily.
    const telemetry = await Promise.allSettled([
      logBrainActivity(merchant.id, 'settings_changed',
        `Platform Sync متدربين: ${result.created} جديد، ${result.updated} محدث، ${result.archived} مؤرشف`,
        { ...result, source: 'platform' }
      ),
      updateByaanSyncStatus(merchant.id, 'active'),
    ]);
    if (telemetry.some((entry) => entry.status === 'rejected')) {
      console.warn('[SariAPI] Platform trainee sync committed but telemetry update failed');
    }

    res.json({ success: true, ...result, mode });
  } catch (e) {
    if ((e as Error)?.name === 'ByaanSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid trainee sync entry',
        errorAr: 'تحتوي دفعة المتدربين على عنصر غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Platform trainee sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت مزامنة المتدربين' });
  }
});

// ── POST /api/v1/platform/sync/settings — Sync settings via Platform Key ──
sariPlatformRouter.post('/sync/settings', async (req: PlatformRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`platform_sync_s_${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  const { settings } = req.body ?? {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ error: 'settings object is required', errorAr: 'كائن الإعدادات مطلوب' });
  }

  try {
    const [{ syncSettings, updateByaanSyncStatus }, { logBrainActivity }] = await Promise.all([
      import('../integrations/byaan'),
      import('../routers-sari-brain'),
    ]);
    const result = await syncSettings(merchant.id, settings);

    const telemetryTasks: Promise<unknown>[] = [updateByaanSyncStatus(merchant.id, 'active')];
    if (result.updated.length > 0) {
      telemetryTasks.push(logBrainActivity(merchant.id, 'settings_changed',
        `Platform Settings Sync: ${result.updated.join(', ')}`,
        { updated: result.updated, source: 'platform' }
      ));
    }
    const telemetry = await Promise.allSettled(telemetryTasks);
    if (telemetry.some((entry) => entry.status === 'rejected')) {
      console.warn('[SariAPI] Platform settings sync committed but telemetry update failed');
    }

    res.json({ success: true, ...result });
  } catch (e) {
    if ((e as Error)?.name === 'ByaanSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid settings sync entry',
        errorAr: 'تحتوي مزامنة الإعدادات على حقل غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Platform settings sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت مزامنة الإعدادات' });
  }
});

// ── POST /api/v1/platform/sync/faqs — Sync FAQs via Platform Key ──
sariPlatformRouter.post('/sync/faqs', async (req: PlatformRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`platform_sync_f_${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  const { faqs, mode: rawFaqMode } = req.body;
  // SEC-2: Whitelist mode parameter
  const mode = rawFaqMode === 'replace' ? 'replace' : 'append';
  if (!Array.isArray(faqs)) {
    return res.status(400).json({ error: 'faqs array is required', errorAr: 'مصفوفة الأسئلة مطلوبة' });
  }
  if (faqs.length > 50) {
    return res.status(400).json({ error: 'Max 50 FAQs per sync', errorAr: 'الحد الأقصى 50 سؤال' });
  }

  try {
    const merchantId = merchant.id;

    // Write to dedicated byaan_faqs table (bot reads from here directly)
    const { syncByaanFaqs } = await import('../integrations/byaan');
    const result = await syncByaanFaqs(merchantId, faqs, mode);

    const { logBrainActivity } = await import('../routers-sari-brain');
    await logBrainActivity(
      merchantId,
      'faq_created',
      `Platform Sync: ${result.created} جديد، ${result.updated} محدّث، ${result.removed} محذوف (${mode})`,
      { created: result.created, updated: result.updated, removed: result.removed, source: 'platform' },
    );

    // Update last_sync_at timestamp
    const { updateByaanSyncStatus } = await import('../integrations/byaan');
    await updateByaanSyncStatus(merchantId, 'active');

    res.json({ success: true, ...result, mode });
  } catch (e) {
    if ((e as Error)?.name === 'ByaanSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid FAQ sync entry',
        errorAr: 'تحتوي دفعة الأسئلة على عنصر غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Platform FAQ sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت المزامنة' });
  }
});

// Complete public CMS snapshot, separate from the academy's short business description.
sariPlatformRouter.post('/sync/site-content', async (req: PlatformRequest, res: Response) => {
  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);
  const { byaanSiteSnapshot } = await import('../integrations/byaan-site-contract');
  const input = byaanSiteSnapshot.safeParse(req.body);
  if (!input.success) return res.status(422).json({ error: 'Invalid public site snapshot', errorAr: 'محتوى الموقع غير صالح أو يتجاوز الحد المدعوم' });
  try {
    const { syncByaanSiteContent, updateByaanSyncStatus } = await import('../integrations/byaan');
    await syncByaanSiteContent(merchant.id, 'public_snapshot', input.data.title, input.data.content);
    await updateByaanSyncStatus(merchant.id, 'active');
    return res.json({ success: true, contentLength: input.data.content.length });
  } catch {
    return res.status(503).json({ error: 'Public site sync unavailable', errorAr: 'مزامنة محتوى الموقع غير متاحة مؤقتًا' });
  }
});

// ── POST /api/v1/platform/sync/knowledge — Feed synced data into Knowledge Engine ──
// Called AFTER all other syncs complete. Reads merchant's products + FAQs + settings,
// composes rich text, and runs it through ingestContent + embedAllSections.
// This makes Byaan data searchable by Sari's RAG-powered AI brain.
// The text is designed to be GPT-analyzable: sections, headings, structured content
// so that Knowledge Engine extracts sales_intel + opportunities (same as website analysis).
sariPlatformRouter.post('/sync/knowledge', async (req: PlatformRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkDistributedLimit(`platform_sync_k:${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`, 3, 60_000),
    'Knowledge sync rate limit exceeded (3/min)',
    'تجاوزت حد مزامنة المعرفة',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const merchantId = merchant.id;
    const parts: string[] = [];

    const sourcePool = await getPool();
    if (!sourcePool) throw new Error('Byaan source content unavailable');
    const [sourcePages] = await sourcePool.execute<any[]>(
      `SELECT title, content FROM byaan_site_content WHERE merchant_id = ? AND page_type = 'public_snapshot'`, [merchantId],
    );
    for (const page of sourcePages) {
      parts.push(`--- ${page.title} ---\n${page.content}`);
    }

    // Accept optional siteContent from Byaan (vision, mission, about, policies)
    const { siteContent } = req.body || {};

    // 1. Merchant profile — rich context for GPT industry detection
    parts.push(`--- معلومات النشاط التجاري ---`);
    const bizName = merchant.business_name || merchant.businessName || '';
    if (bizName) parts.push(`اسم النشاط: ${bizName}`);
    if ((merchant as any).description) parts.push(`وصف النشاط: ${(merchant as any).description}`);
    if ((merchant as any).phone) parts.push(`هاتف التواصل: ${(merchant as any).phone}`);
    if ((merchant as any).website_url || (merchant as any).websiteUrl) parts.push(`الموقع الإلكتروني: ${(merchant as any).website_url || (merchant as any).websiteUrl}`);
    if ((merchant as any).industry) parts.push(`القطاع: ${(merchant as any).industry}`);

    // 2. Site content — academy identity (about, vision, mission, policies)
    if (siteContent && typeof siteContent === 'string' && siteContent.trim().length > 20) {
      // PEN-BYAAN-01: Clean CMS content (may contain HTML/JSON-LD artifacts from Byaan pages)
      const { cleanScrapedText } = await import('../_core/websiteAnalyzer');
      const cleanSiteContent = cleanScrapedText(stripHtml(siteContent));
      parts.push(`\n--- هوية الأكاديمية ---`);
      parts.push(cleanSiteContent.substring(0, 5000));
    }

    // 3. Products (courses) — FULL descriptions for deep understanding
    // Filter active only + non-expired to prevent stale knowledge
    const allProducts = await (getProductsByMerchantId as any)(merchantId);
    const now = new Date();
    const products = allProducts.filter((p: any) => {
      if (!p.isActive && p.isActive !== undefined) return false;
      // Filter out expired courses
      const endDate = p.courseEndDate || p.course_end_date;
      if (endDate && new Date(endDate) < now) return false;
      return true;
    });
    if (products.length > 0) {
      parts.push(`\n--- الدورات والمنتجات المتاحة (${products.length}) ---`);
      for (const p of products) {
        const name = p.name || p.nameAr || 'بدون اسم';
        let line = `\n• ${name}`;
        if (p.price) line += `\nالسعر: ${formatProductPrice(p)}`;
        if (p.category) line += `\nالتصنيف: ${p.category}`;
        
        // Course dates
        const startDate = p.courseStartDate || p.course_start_date;
        const endDate = p.courseEndDate || p.course_end_date;
        if (startDate) line += `\nتاريخ البداية: ${new Date(startDate).toLocaleDateString('ar-SA')}`;
        if (endDate) line += `\nتاريخ النهاية: ${new Date(endDate).toLocaleDateString('ar-SA')}`;
        
        // Seats
        const maxStudents = p.maxStudents || p.max_students;
        const enrolled = p.enrolledCount || p.enrolled_count || 0;
        if (maxStudents) {
          const remaining = Math.max(0, maxStudents - enrolled);
          line += `\nالمقاعد: ${remaining} متبقي من ${maxStudents}`;
          if (remaining === 0) line += ` ⛔ مكتملة`;
        }
        
        // Registration
        const regOpen = p.registrationOpen ?? p.registration_open;
        if (regOpen === 0 || regOpen === false) line += `\nالتسجيل: مغلق`;
        
        if (p.description) line += `\nالوصف: ${(p.description as string).substring(0, 2000)}`;
        parts.push(line);
      }
    }

    // 4. FAQs — only active rows explicitly enabled for Sari knowledge.
    // Fail visibly when the bounded contract is exceeded; partial ingestion would
    // leave the merchant believing all enabled answers were available to the bot.
    const { getByaanFaqsForKnowledge, BYAAN_KNOWLEDGE_FAQ_LIMIT } = await import('../integrations/byaan');
    const knowledgeFaqs = await getByaanFaqsForKnowledge(merchantId);
    if (knowledgeFaqs.exceedsLimit) {
      return res.status(422).json({
        success: false,
        error: 'Too many Byaan FAQs enabled for knowledge synchronization',
        errorAr: `عدد أسئلة بيان المفعلة لمعرفة ساري يتجاوز الحد (${BYAAN_KNOWLEDGE_FAQ_LIMIT}). عطّل الزائد ثم أعد المزامنة.`,
        limit: BYAAN_KNOWLEDGE_FAQ_LIMIT,
      });
    }
    let allFaqs: any[] = knowledgeFaqs.items;
    if (allFaqs.length === 0 && !knowledgeFaqs.hasManagedFaqs) {
      const { getActiveFaqsForBot } = await import('../db');
      allFaqs = await getActiveFaqsForBot(merchantId);
    }
    if (allFaqs.length > 0) {
      parts.push(`\n--- الأسئلة الشائعة والمعلومات (${allFaqs.length}) ---`);
      for (const f of allFaqs) {
        parts.push(`س: ${f.question}\nج: ${f.answer}`);
      }
    }

    // 5. Discovered pages content (from previous website analysis)
    const pool = await getPool();
    if (pool) {
      try {
        const [pages] = await pool.execute(
          `SELECT page_type, title, content FROM discovered_pages WHERE merchant_id = ? AND is_active = 1 AND content IS NOT NULL AND LENGTH(content) > 50 ORDER BY page_type LIMIT 20`,
          [merchantId]
        );
        if (Array.isArray(pages) && pages.length > 0) {
          // PEN-BYAAN-02: Clean legacy page content at read-time
          const { cleanScrapedText: cleanPage } = await import('../_core/websiteAnalyzer');
          parts.push(`\n--- صفحات الموقع المكتشفة ---`);
          for (const page of pages as any[]) {
            parts.push(`\n[${page.title || page.page_type}]\n${cleanPage((page.content || '')).substring(0, 3000)}`);
          }
        }
      } catch { /* skip — table might not exist */ }
    }

    // 6. Statistics — social proof for sales intel
    let customerCount = 0;
    if (pool) {
      try {
        const { getCustomerProfileCount } = await import('../db/customer-intelligence');
        customerCount = await getCustomerProfileCount(merchantId);
      } catch { /* skip */ }
    }
    if (customerCount > 0 || products.length > 0) {
      parts.push(`\n--- إحصائيات ---`);
      if (customerCount > 0) parts.push(`عدد العملاء/المتدربين: ${customerCount}`);
      parts.push(`عدد المنتجات/الدورات: ${products.length}`);
      if (allFaqs.length > 0) parts.push(`عدد الأسئلة الشائعة: ${allFaqs.length}`);
    }

    const fullText = parts.join('\n');

    // classifyContent truncates after 100k characters. Reject an oversized
    // canonical snapshot instead of claiming that a silently truncated prefix
    // represents all courses, pages, and enabled FAQs.
    const knowledgeInputLimit = 100_000;
    if (fullText.length > knowledgeInputLimit) {
      return res.status(422).json({
        success: false,
        error: 'Byaan knowledge snapshot exceeds the supported input size',
        errorAr: 'حجم معرفة بيان يتجاوز الحد المدعوم. قلّل أو اختصر المحتوى المفعّل ثم أعد المزامنة.',
        limit: knowledgeInputLimit,
      });
    }

    if (fullText.trim().length < 50) {
      return res.json({ success: true, ingested: false, reason: 'insufficient_content', sectionsCount: 0 });
    }

    // Run through Knowledge Engine — same GPT pipeline as website analysis:
    // classifyContent → analyzeSalesIntelligence → evolveKnowledge
    const { ingestContent } = await import('../ai/knowledge-engine');
    const ingestionResult = await ingestContent(
      merchantId, fullText, 'byaan_sync',
      { businessName: bizName, industry: (merchant as any).industry },
      `byaan-sync://${req.tenantDomain || 'unknown'}`
    );

    // Persist the exact current snapshot after AI analysis succeeds. This is the
    // authoritative bot input: a transaction inserts the new chunks and only
    // then disables older auto-generated Byaan sections. Merchant-edited rows
    // are intentionally preserved.
    const snapshotChunkSize = 12_000;
    const snapshotChunks = Array.from(
      { length: Math.ceil(fullText.length / snapshotChunkSize) },
      (_, index) => fullText.slice(index * snapshotChunkSize, (index + 1) * snapshotChunkSize),
    );
    const knowledgeDb = await import('../db/knowledge');
    const snapshotResult = await knowledgeDb.replaceByaanKnowledgeSnapshot(
      merchantId,
      snapshotChunks,
      crypto.randomUUID(),
    );

    // Run RAG embeddings
    let embeddedCount = 0;
    try {
      const { embedAllSections } = await import('../ai/rag-engine');
      embeddedCount = await embedAllSections(merchantId, true);
    } catch { /* non-blocking */ }

    // Invalidate knowledge cache
    try {
      await knowledgeDb.invalidateCache(merchantId);
    } catch { /* non-blocking */ }

    const { logBrainActivity } = await import('../routers-sari-brain');
    const evolve = ingestionResult?.evolveResult;
    const salesIntel = ingestionResult?.salesIntel;
    await logBrainActivity(merchantId, 'knowledge_synced',
      `بيان → عقل ساري: ${products.length} منتج + ${allFaqs.length} FAQ → ${evolve?.added || 0} section جديد, ${evolve?.evolved || 0} محدّث | ${salesIntel?.usps?.length || 0} USP, ${salesIntel?.sellingTips?.length || 0} tip`,
      { products: products.length, faqs: allFaqs.length, embedded: embeddedCount, source: 'byaan_sync', snapshot: snapshotResult, evolve, salesIntel: { usps: salesIntel?.usps?.length || 0, tips: salesIntel?.sellingTips?.length || 0, opportunities: salesIntel?.opportunities?.length || 0 } }
    );

    res.json({
      success: true,
      ingested: true,
      inputLength: fullText.length,
      sections: evolve?.added || 0,
      evolved: evolve?.evolved || 0,
      embedded: embeddedCount,
      snapshotChunks: snapshotResult.inserted,
      staleSectionsDisabled: snapshotResult.disabled,
      expiredSnapshotChunksPruned: snapshotResult.pruned,
      salesIntel: {
        usps: salesIntel?.usps?.length || 0,
        sellingTips: salesIntel?.sellingTips?.length || 0,
        opportunities: salesIntel?.opportunities?.length || 0,
      },
    });
  } catch (e) {
    console.error('[SariAPI] Platform knowledge sync failed:', e);
    res.status(500).json({ error: 'Knowledge sync failed', errorAr: 'فشلت مزامنة المعرفة' });
  }
});

// ── GET /api/v1/platform/status — Check connection status + sync stats ──
sariPlatformRouter.get('/status', async (req: PlatformRequest, res: Response) => {
  // PEN-SYNC-03: Dedicated rate limit for status reads (DB-heavy)
  const limitResponse = respondToDistributedLimit(
    res,
    await checkDistributedLimit(`platform_status:${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`, 15, 60_000),
    'Status rate limit exceeded (15/min)',
    'تجاوزت حد فحص الحالة',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) {
    return res.json({
      connected: false,
      platform: req.platform || 'unknown',
      tenantDomain: req.tenantDomain || null,
      message: 'No merchant linked to this domain',
      messageAr: 'لا يوجد تاجر مربوط بهذا الدومين',
    });
  }

  try {
    const { getByaanConnection } = await import('../integrations/byaan');
    const { getIntegrationAudienceCount } = await import('../integrations/audience-count');
    const connection = await getByaanConnection(merchant.id);

    // Get product + customer counts
    const products = await (getProductsByMerchantId as any)(merchant.id);
    const pool = await getPool();
    let customerCount = 0;
    let faqCount = 0;
    let faqCategories: string[] = [];
    let knowledgeSectionCount = 0;
    let discoveredPageCount = 0;
    let discoveredPageTitles: string[] = [];

    if (pool) {
      try {
        customerCount = await getIntegrationAudienceCount(merchant.id, req.platform);
      } catch (e) { /* skip */ }

      // FAQs count + categories
      try {
        const [faqRows] = await pool.execute(
          `SELECT COUNT(*) as cnt FROM extracted_faqs WHERE merchant_id = ? AND source_status = 'active'`,
          [merchant.id]
        );
        faqCount = (faqRows as any[])?.[0]?.cnt || 0;

        const [catRows] = await pool.execute(
          `SELECT DISTINCT category FROM extracted_faqs
           WHERE merchant_id = ? AND source_status = 'active' AND category IS NOT NULL`,
          [merchant.id]
        );
        faqCategories = (catRows as any[])?.map((r: any) => r.category).filter(Boolean) || [];
      } catch (e) { /* skip */ }

      // Knowledge sections count
      try {
        const [ksRows] = await pool.execute(
          `SELECT COUNT(*) as cnt FROM knowledge_sections WHERE merchant_id = ?`,
          [merchant.id]
        );
        knowledgeSectionCount = (ksRows as any[])?.[0]?.cnt || 0;
      } catch (e) { /* skip */ }

      // Discovered pages — PEN-SYNC-05: separate COUNT for accuracy
      try {
        const [countRows] = await pool.execute(
          `SELECT COUNT(*) as cnt FROM discovered_pages WHERE merchant_id = ? AND is_active = 1`,
          [merchant.id]
        );
        discoveredPageCount = (countRows as any[])?.[0]?.cnt || 0;

        const [dpRows] = await pool.execute(
          `SELECT title, page_type FROM discovered_pages WHERE merchant_id = ? AND is_active = 1 ORDER BY id DESC LIMIT 20`,
          [merchant.id]
        );
        discoveredPageTitles = (dpRows as any[])?.map((r: any) => r.title || r.page_type).filter(Boolean) || [];
      } catch (e) { /* skip */ }
    }

    res.json({
      connected: true,
      platform: req.platform || 'byaan',
      merchantId: merchant.id,
      businessName: merchant.business_name || merchant.businessName,
      tenantDomain: connection?.tenant_domain || req.tenantDomain,
      syncStatus: connection?.sync_status || 'unknown',
      lastSyncAt: connection?.last_sync_at || null,
      // PEN-SYNC-02: Don't expose raw error messages — only boolean flag
      hasSyncErrors: !!connection?.sync_errors,
      stats: {
        products: products.length,
        productNames: products.slice(0, 20).map((p: any) => p.name),
        customers: customerCount,
        faqs: faqCount,
        faqCategories,
        knowledgeSections: knowledgeSectionCount,
        discoveredPages: discoveredPageCount,
        discoveredPageTitles,
      },
    });
  } catch (e) {
    console.error('[SariAPI] Platform status failed:', e);
    res.status(500).json({ error: 'Status check failed', errorAr: 'فشل فحص الحالة' });
  }
});

// ── POST /api/v1/platform/request-resync — Request Byaan to push data again ──
sariPlatformRouter.post('/request-resync', async (req: PlatformRequest, res: Response) => {
  // PEN-SYNC-05: Tight rate limit for resync (outbound HTTP trigger)
  const limitResponse = respondToDistributedLimit(
    res,
    await checkDistributedLimit(`platform_resync:${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`, 3, 60_000),
    'Resync rate limit exceeded (3/min)',
    'تجاوزت حد إعادة المزامنة (3/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const { getByaanConnection, requestByaanResync } = await import('../integrations/byaan');
    const connection = await getByaanConnection(merchant.id);

    if (!connection || !connection.api_base_url) {
      return res.status(400).json({
        error: 'No Byaan connection configured for this merchant',
        errorAr: 'لا يوجد ربط مع بيان لهذا التاجر',
      });
    }


    const result = await requestByaanResync(merchant.id);
    if (!result.success) {
      return res.status(502).json({
        success: false,
        outcome: result.receipt.outcome, requestId: result.receipt.requestId, retryable: false,
        message: 'Byaan did not acknowledge the request; do not automatically repeat it',
        messageAr: 'لم نتأكد من قبول بيان للطلب؛ لا تُعد إرساله تلقائيًا',
      });
    }
    const { logBrainActivity } = await import('../routers-sari-brain');
    await logBrainActivity(merchant.id, 'settings_changed', 'قبل بيان طلب إعادة المزامنة — الاكتمال غير مؤكد', { source: 'platform' }).catch(() => {});
    return res.status(202).json({
      success: true,
      accepted: true,
      requestId: result.receipt.requestId,
      status: 'queued',
      message: 'Signed resync request sent to Byaan successfully',
      messageAr: 'تم إرسال طلب إعادة المزامنة الموقع لبيان بنجاح',
    });
  } catch (e) {
    console.error('[SariAPI] Request resync failed:', e);
    res.status(500).json({ error: 'Resync request failed', errorAr: 'فشل طلب إعادة المزامنة' });
  }
});

// ════════════════════════════════════════════════════════════════
// Platform Dashboard Endpoints — /api/v1/platform/merchant/*
// (Byaan dashboard reads Sari data for a specific tenant)
// ════════════════════════════════════════════════════════════════

// ── GET /api/v1/platform/merchant/stats — Dashboard statistics ──
sariPlatformRouter.get('/merchant/stats', async (req: PlatformRequest, res: Response) => {
  // SEC-1: Rate limit dashboard reads
  const limitResponse = respondToDistributedLimit(
    res,
    await checkDistributedLimit(`platform_dash:${req.platform || 'unknown'}:${req.tenantDomain || 'unscoped'}`, 60, 60_000),
    'Dashboard rate limit exceeded',
    'تجاوزت حد طلبات لوحة التحكم',
  );
  if (limitResponse) return limitResponse;

  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const merchantId = merchant.id;

    const { getConversionSummary } = await import('../integrations/byaan');
    const [overview, conversationMetrics, conversionSummary] = await Promise.all([
      getApiKnowledgeOverview(merchantId),
      getPlatformConversationMetrics(merchantId),
      getConversionSummary(merchantId),
    ]);

    const totalConversations = conversationMetrics.total;
    const responseRate = totalConversations > 0
      ? Math.round((conversationMetrics.responded / totalConversations) * 100)
      : 0;

    res.json({
      totalConversations,
      totalEnrollments: conversionSummary.totalEnrollments,
      totalRevenue: conversionSummary.totalRevenue,
      responseRate,
      // Extra fields for richer dashboards
      totalProducts: overview.products,
      totalFaqs: overview.faqs,
    });
  } catch (e) {
    console.error('[SariAPI] Platform merchant stats failed:', e);
    res.status(500).json({ error: 'Failed to fetch stats', errorAr: 'فشل جلب الإحصائيات' });
  }
});

// ── GET /api/v1/platform/merchant/conversations — Paginated conversations ──
sariPlatformRouter.get('/merchant/conversations', async (req: PlatformRequest, res: Response) => {
  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const query = normalizePlatformConversationQuery(req.query);
    const result = await listPlatformConversations(merchant.id, query);
    const totalPages = Math.ceil(result.total / query.limit);

    res.json({
      conversations: result.data.map(c => ({
        id: `conv_${c.id}`,
        customerName: c.customerName || 'غير معروف',
        phone: c.customerPhone,
        lastMessage: c.lastMessage || '',
        messageCount: c.messageCount || 0,
        date: c.lastMessageAt ? new Date(c.lastMessageAt).toISOString().split('T')[0] : c.createdAt ? new Date(c.createdAt).toISOString().split('T')[0] : null,
        status: c.status || 'active',
      })),
      pagination: {
        from: result.data.length > 0 ? query.offset + 1 : 0,
        to: query.offset + result.data.length,
        total: result.total,
        prevPage: query.page > 1 ? query.page - 1 : null,
        nextPage: query.offset + result.data.length < result.total ? query.page + 1 : null,
        currentPage: query.page,
        totalPages,
        status: query.status,
      },
    });
  } catch (e) {
    if ((e as Error)?.name === 'ApiReadModelValidationError') {
      return res.status(400).json({ error: 'Invalid conversations query', errorAr: 'معاملات المحادثات غير صالحة' });
    }
    console.error('[SariAPI] Platform merchant conversations failed:', e);
    res.status(500).json({ error: 'Failed to fetch conversations', errorAr: 'فشل جلب المحادثات' });
  }
});

// ── GET /api/v1/platform/merchant/instances — WhatsApp instances ──
sariPlatformRouter.get('/merchant/instances', async (req: PlatformRequest, res: Response) => {
  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const instances = await listPublicWhatsAppInstances(merchant.id);
    res.json({
      total: instances.length,
      instances,
    });
  } catch (e) {
    console.error('[SariAPI] Platform merchant instances failed:', e);
    res.status(500).json({ error: 'Failed to fetch instances', errorAr: 'فشل جلب الأرقام' });
  }
});

// ── GET /api/v1/platform/merchant/enrollments — Enrollment report ──
sariPlatformRouter.get('/merchant/enrollments', async (req: PlatformRequest, res: Response) => {
  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const { period, limit } = normalizePlatformEnrollmentQuery(req.query);

    // Resolve the period before querying so totals are calculated by MySQL over
    // the complete ledger, not an in-memory slice of the newest rows.
    const now = new Date();
    let periodStart: Date;
    switch (period) {
      case 'week':
        periodStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
      case 'month':
        periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
        break;
      case 'year':
        periodStart = new Date(now.getFullYear(), 0, 1);
        break;
      default:
        periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
    }

    const { getConversionPage, getConversionSummary } = await import('../integrations/byaan');
    const [summary, enrollmentPage] = await Promise.all([
      getConversionSummary(merchant.id, periodStart),
      getConversionPage(merchant.id, limit, 'enrollment', periodStart),
    ]);

    res.json({
      period,
      totalEnrollments: summary.totalEnrollments,
      totalPayments: summary.totalPayments,
      totalRevenue: summary.totalRevenue,
      returnedEnrollments: enrollmentPage.data.length,
      enrollments: enrollmentPage.data.map((c) => ({
        id: c.id,
        customerName: c.customer_name,
        phone: c.customer_phone,
        productName: c.product_name,
        amount: Number(c.amount) || 0,
        status: c.status,
        date: c.created_at,
      })),
    });
  } catch (e) {
    if ((e as Error)?.name === 'ApiReadModelValidationError') {
      return res.status(400).json({ error: 'Invalid enrollments query', errorAr: 'معاملات التسجيلات غير صالحة' });
    }
    console.error('[SariAPI] Platform merchant enrollments failed:', e);
    res.status(500).json({ error: 'Failed to fetch enrollments', errorAr: 'فشل جلب التسجيلات' });
  }
});

// ── GET /api/v1/platform/merchant/status — Connection status ──
sariPlatformRouter.get('/merchant/status', async (req: PlatformRequest, res: Response) => {
  const merchant = req.tenantMerchant;

  if (!merchant) {
    return res.json({ connected: false, merchant: null });
  }

  try {
    // Get Byaan connection details
    const { getByaanConnection } = await import('../integrations/byaan');
    const connection = await getByaanConnection(merchant.id);

    // Count safe projections in SQL; do not decrypt provider tokens to compute status.
    const instanceCounts = await getPublicWhatsAppInstanceCounts(merchant.id);

    res.json({
      connected: true,
      merchant: {
        id: merchant.id,
        businessName: merchant.businessName,
        status: merchant.status,
      },
      whatsapp: {
        totalInstances: instanceCounts.totalInstances,
        activeInstances: instanceCounts.activeInstances,
        hasActiveNumber: instanceCounts.activeInstances > 0,
      },
      sync: connection ? {
        status: connection.sync_status,
        lastSyncAt: connection.last_sync_at,
        // PEN-SYNC-07: Don't expose raw error messages — only boolean flag
        hasErrors: !!connection.sync_errors,
      } : null,
    });
  } catch (e) {
    console.error('[SariAPI] Platform merchant status failed:', e);
    res.status(500).json({ error: 'Failed to fetch status', errorAr: 'فشل جلب الحالة' });
  }
});

// ── PUT /api/v1/platform/merchant/instances/:id — Toggle WhatsApp instance ──
sariPlatformRouter.put('/merchant/instances/:id', async (req: PlatformRequest, res: Response) => {
  const merchant = req.tenantMerchant;
  if (!merchant) return merchantNotFound(res);

  try {
    const instanceId = normalizeRestInstanceId(req.params.id);
    const input = normalizeRestInstanceMutationBody(req.body);
    const result = await mutateRestWhatsAppInstance(merchant.id, instanceId, input);
    return respondToInstanceMutation(res, result);
  } catch (e) {
    const handled = respondToInstanceMutationError(res, e);
    if (handled) return handled;
    console.error('[SariAPI] Platform merchant instance toggle failed:', e);
    return res.status(500).json({ error: 'Failed to update instance', errorAr: 'فشل تحديث الرقم' });
  }
});

// ════════════════════════════════════════════════════════════════
// Byaan Integration — Merchant-Authenticated Endpoints  
// (Uses Bearer API key, scoped to merchant)
// ════════════════════════════════════════════════════════════════

// ── POST /api/v1/sync/trainees — Sync trainees from Byaan ───
sariApiRouter.post('/sync/trainees', async (req: AuthenticatedRequest, res: Response) => {
  // PEN-BYAAN-05: Sync-specific rate limit
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`sync_t_${req.apiKeyId || 'unknown'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const { trainees, mode: rawTraineeMode } = req.body ?? {};
  if (rawTraineeMode !== undefined && rawTraineeMode !== 'append' && rawTraineeMode !== 'replace') {
    return res.status(400).json({ error: 'mode must be append or replace', errorAr: 'يجب أن يكون الوضع append أو replace' });
  }
  const mode = rawTraineeMode === 'replace' ? 'replace' : 'append';
  if (!Array.isArray(trainees)) {
    return res.status(400).json({ error: 'trainees array is required', errorAr: 'مصفوفة المتدربين مطلوبة' });
  }
  if (trainees.length > 500) {
    return res.status(400).json({ error: 'Max 500 trainees per sync', errorAr: 'الحد الأقصى 500 متدرب' });
  }

  try {
    const [{ syncTrainees, updateByaanSyncStatus }, { logBrainActivity }] = await Promise.all([
      import('../integrations/byaan'),
      import('../routers-sari-brain'),
    ]);
    const result = await syncTrainees(req.merchant.id, trainees, mode);

    const telemetry = await Promise.allSettled([
      logBrainActivity(req.merchant.id, 'settings_changed',
        `API Sync متدربين: ${result.created} جديد، ${result.updated} محدث، ${result.archived} مؤرشف`,
        { ...result, source: 'api' }
      ),
      updateByaanSyncStatus(req.merchant.id, 'active'),
    ]);
    if (telemetry.some((entry) => entry.status === 'rejected')) {
      console.warn('[SariAPI] API trainee sync committed but telemetry update failed');
    }

    res.json({ success: true, ...result, mode });
  } catch (e) {
    if ((e as Error)?.name === 'ByaanSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid trainee sync entry',
        errorAr: 'تحتوي دفعة المتدربين على عنصر غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Trainee sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت مزامنة المتدربين' });
  }
});

// ── POST /api/v1/sync/settings — Sync settings (whitelist) ──
sariApiRouter.post('/sync/settings', async (req: AuthenticatedRequest, res: Response) => {
  // PEN-R2-02: Sync-specific rate limit for settings
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`sync_s_${req.apiKeyId || 'unknown'}`),
    'Sync rate limit exceeded (10/min)',
    'تجاوزت حد المزامنة (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;

  const { settings } = req.body ?? {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ error: 'settings object is required', errorAr: 'كائن الإعدادات مطلوب' });
  }

  try {
    const [{ syncSettings }, { logBrainActivity }] = await Promise.all([
      import('../integrations/byaan'),
      import('../routers-sari-brain'),
    ]);
    const result = await syncSettings(req.merchant.id, settings);

    if (result.updated.length > 0) {
      const telemetry = await Promise.allSettled([
        logBrainActivity(req.merchant.id, 'settings_changed',
          `API Settings Sync: ${result.updated.join(', ')}`,
          { updated: result.updated, source: 'api' }
        ),
      ]);
      if (telemetry.some((entry) => entry.status === 'rejected')) {
        console.warn('[SariAPI] API settings sync committed but telemetry update failed');
      }
    }

    res.json({ success: true, ...result });
  } catch (e) {
    if ((e as Error)?.name === 'ByaanSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid settings sync entry',
        errorAr: 'تحتوي مزامنة الإعدادات على حقل غير صالح أو يتجاوز الحدود',
      });
    }
    console.error('[SariAPI] Settings sync failed:', e);
    res.status(500).json({ error: 'Sync failed', errorAr: 'فشلت مزامنة الإعدادات' });
  }
});

// ── POST /api/v1/connect/byaan — Activate Byaan integration ─
sariApiRouter.post('/connect/byaan', async (req: AuthenticatedRequest, res: Response) => {
  const { tenantDomain, permissions, apiBaseUrl, webhookSecret } = req.body;
  if ((webhookSecret !== undefined && (typeof webhookSecret !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(webhookSecret)))
    || (apiBaseUrl !== undefined && (typeof apiBaseUrl !== 'string' || apiBaseUrl.length > 300))
    || (permissions !== undefined && (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)
      || Object.values(permissions).some(value => typeof value !== 'boolean')))) {
    return res.status(422).json({ error: 'Invalid Byaan connection parameters', errorAr: 'إعدادات ربط بيان غير صالحة' });
  }
  if (!tenantDomain) {
    return res.status(400).json({ error: 'tenantDomain is required', errorAr: 'نطاق التيننت مطلوب' });
  }
  // PEN-BYAAN-04: Validate domain format
  const cleanDomain = stripHtml(String(tenantDomain));
  if (!isValidDomain(cleanDomain)) {
    return res.status(400).json({ error: 'Invalid domain format', errorAr: 'تنسيق النطاق غير صالح' });
  }

  try {
    // PEN-R2-04: Check if merchant is already connected to another platform
    const { checkExistingIntegrations } = await import('../integrations/platform-checker');
    const existing = await checkExistingIntegrations(req.merchant.id);
    const otherPlatform = existing.find(connection => connection.platform !== 'byaan');
    if (otherPlatform) {
      const connectedTo = otherPlatform.name;
      return res.status(409).json({
        error: `Already connected to ${connectedTo}. Disconnect first.`,
        errorAr: `التاجر مربوط بـ${connectedTo} بالفعل. افصل المنصة الحالية أولاً.`,
      });
    }

    const { createByaanConnection } = await import('../integrations/byaan');
    const connection = await createByaanConnection(req.merchant.id, cleanDomain, permissions, apiBaseUrl, webhookSecret);

    const { logBrainActivity } = await import('../routers-sari-brain');
    await logBrainActivity(req.merchant.id, 'settings_changed', `تم ربط بيان: ${cleanDomain}`, { tenantDomain: cleanDomain });

    const connected = Boolean((connection as any)?.is_active && (connection as any)?.verified_at);
    res.status(connected ? 200 : 202).json({
      success: connected,
      pendingVerification: !connected,
      message: connected ? 'Byaan tenant connected' : 'Domain ownership verification is required',
      messageAr: connected ? 'تم ربط تيننت بيان' : 'يلزم التحقق من ملكية نطاق بيان قبل تفعيل الربط',
      connection,
    });
  } catch (e) {
    console.error('[SariAPI] Byaan connect failed');
    res.status(500).json({ error: 'Connection failed', errorAr: 'فشل الربط' });
  }
});

// ── DELETE /api/v1/connect/byaan — Disconnect Byaan ─────────
sariApiRouter.delete('/connect/byaan', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { deleteByaanConnection } = await import('../integrations/byaan');
    await deleteByaanConnection(req.merchant.id);

    const { logBrainActivity } = await import('../routers-sari-brain');
    await logBrainActivity(req.merchant.id, 'settings_changed', 'تم فصل ربط بيان');

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Disconnect failed', errorAr: 'فشل فصل الربط' });
  }
});

// ── GET /api/v1/conversions — Enrollment/payment log ────────
sariApiRouter.get('/conversions', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { getConversionPage } = await import('../integrations/byaan');
    const parsedLimit = Number.parseInt(String(req.query.limit || '20'), 10);
    const limit = Number.isSafeInteger(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 20;
    const actionType = req.query.type as string | undefined;
    if (actionType && !VALID_ACTION_TYPES.includes(actionType as typeof VALID_ACTION_TYPES[number])) {
      return res.status(400).json({ error: 'Invalid conversion type', errorAr: 'نوع العملية غير صالح' });
    }

    const page = await getConversionPage(
      req.merchant.id,
      limit,
      actionType as typeof VALID_ACTION_TYPES[number] | undefined,
    );
    res.json(page);
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch conversions', errorAr: 'فشل جلب التسجيلات' });
  }
});

// ── GET /api/v1/conversions/:id/history — Reported state history ──
sariApiRouter.get('/conversions/:id/history', async (req: AuthenticatedRequest, res: Response) => {
  if(!/^[1-9]\d{0,9}$/.test(String(req.params.id))||Number(req.params.id)>2147483647){
    return res.status(400).json({error:'Invalid conversion id',errorAr:'معرّف العملية غير صالح'});
  }
  try{
    const {getApiConversionHistory}=await import('../integrations/api-conversion-history');
    const result=await getApiConversionHistory(req.merchant.id,{apiKeyId:req.apiKeyId!,keyHash:req.apiKeyHash!},{conversionId:Number(req.params.id)});
    return res.json(result);
  }catch(e){
    const name=(e as Error)?.name;
    if(name==='ConversionAccessDenied')return res.status(403).json({error:'Conversion access denied',errorAr:'صلاحية قراءة العملية غير متاحة'});
    if(name==='ConversionNotFound')return res.status(404).json({error:'Conversion not found',errorAr:'العملية غير موجودة'});
    if(name==='ConversionHistoryConflict')return res.status(409).json({error:'Conversion history requires review',errorAr:'سجل العملية يحتاج مراجعة'});
    return res.status(503).json({error:'Conversion history unavailable',errorAr:'سجل العملية غير متاح مؤقتًا'});
  }
});

// ── POST /api/v1/conversions — Record a conversion ──────────
sariApiRouter.post('/conversions', async (req: AuthenticatedRequest, res: Response) => {
  const limitResponse = respondToDistributedLimit(
    res,
    await checkSyncLimit(`conversion_${req.apiKeyId || 'unknown'}`),
    'Conversion write limit exceeded (10/min)',
    'تجاوزت حد تسجيل العمليات (10/دقيقة)',
  );
  if (limitResponse) return limitResponse;
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Conversion object is required', errorAr: 'بيانات العملية مطلوبة' });
  }
  const headerRef = req.headers['idempotency-key'];
  if (Array.isArray(headerRef)) {
    return res.status(400).json({ error: 'Invalid Idempotency-Key', errorAr: 'مفتاح منع التكرار غير صالح' });
  }
  const bodyRef = (req.body as Record<string, unknown>).externalRef;
  if (headerRef && bodyRef !== undefined && bodyRef !== headerRef) {
    return res.status(409).json({ error: 'Idempotency-Key does not match externalRef', errorAr: 'مفتاح منع التكرار لا يطابق المرجع الخارجي' });
  }
  const payload = {
    ...(req.body as Record<string, unknown>),
    externalRef: bodyRef ?? headerRef,
  };

  try {
    const { recordConversion } = await import('../integrations/byaan');
    const result = await recordConversion(req.merchant.id, payload, {apiKeyId:req.apiKeyId!,keyHash:req.apiKeyHash!});
    res.status(result.created ? 201 : 200).json({ success: true, ...result });
  } catch (e) {
    if ((e as Error)?.name === 'ConversionAccessDenied') {
      return res.status(403).json({error:'Conversion access denied',errorAr:'صلاحية تسجيل العملية غير متاحة'});
    }
    if ((e as Error)?.name === 'ConversionHistoryConflict') {
      return res.status(409).json({error:'Conversion history requires review',errorAr:'سجل العملية يحتاج مراجعة'});
    }
    if ((e as Error)?.name === 'ByaanSyncValidationError') {
      return res.status(422).json({
        error: 'Invalid conversion event',
        errorAr: 'بيانات العملية غير صالحة أو تتجاوز الحدود',
      });
    }
    if ((e as Error)?.name === 'ApiConversionConflictError') {
      return res.status(409).json({
        error: 'externalRef already belongs to a different event or terminal state',
        errorAr: 'المرجع الخارجي مرتبط بعملية مختلفة أو حالة نهائية',
      });
    }
    res.status(500).json({ error: 'Failed to record conversion', errorAr: 'فشل تسجيل العملية' });
  }
});

// ── GET /api/v1/integration — Get integration info + terminology ──
sariApiRouter.get('/integration', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { getIntegrationSource, getTerminology, getByaanConnection } = await import('../integrations/byaan');
    const source = await getIntegrationSource(req.merchant.id);
    const terminology = getTerminology(source);
    const byaanConnection = source === 'byaan' ? await getByaanConnection(req.merchant.id) : null;

    res.json({
      source,
      isLocked: source !== 'none',
      terminology,
      byaan: byaanConnection ? {
        tenantDomain: byaanConnection.tenant_domain,
        syncStatus: byaanConnection.sync_status,
        lastSyncAt: byaanConnection.last_sync_at,
      } : null,
    });
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch integration info', errorAr: 'فشل جلب معلومات الربط' });
  }
});

// ── GET /api/v1/instances — WhatsApp instances ──────────────
sariApiRouter.get('/instances', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const instances = await listPublicWhatsAppInstances(req.merchant.id);
    res.json({
      total: instances.length,
      data: instances,
    });
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch instances', errorAr: 'فشل جلب الأرقام' });
  }
});

// ── PUT /api/v1/instances/:id — Toggle instance ─────────────
sariApiRouter.put('/instances/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const instanceId = normalizeRestInstanceId(req.params.id);
    const input = normalizeRestInstanceMutationBody(req.body);
    const result = await mutateRestWhatsAppInstance(req.merchant.id, instanceId, input);
    return respondToInstanceMutation(res, result);
  } catch (e) {
    const handled = respondToInstanceMutationError(res, e);
    if (handled) return handled;
    return res.status(500).json({ error: 'Failed to update instance', errorAr: 'فشل تحديث الرقم' });
  }
});
