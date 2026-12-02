import { TRPCError } from '@trpc/server';
import { getPool } from '../../db';
import { sendEmail } from '../../_core/emailService';
import { notifyOwner } from '../../_core/notification';
import { decryptSecret, encryptSecret, maskCredential } from '../../security/secrets';
import { buildGreenApiWebhookSettings, resolveGreenApiBaseUrl } from '../../whatsapp/green-api-safety';
import { deriveGreenWebhookToken } from './green-webhook-token';

export type ClaimedPoolInstance = {
  poolId: number;
  instanceId: string;
  token: string;
  apiUrl: string;
};

const POOL_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
let lastPoolAlertState: { reason: 'low' | 'empty'; sentAt: number } | null = null;

export function resetPoolAlertThrottleForTests(): void {
  lastPoolAlertState = null;
}

function assertStrictGreenApiUrl(url: string): string {
  const parsed = new URL(url);
  const allowedHosts = ['api.green-api.com', 'api.greenapi.com'];
  const isAllowed = allowedHosts.some(h => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`));
  if (!isAllowed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: `Invalid Green API domain: ${parsed.hostname}` });
  }
  return parsed.origin;
}

async function resolveSuperAdminEmails(): Promise<string[]> {
  const emails = new Set<string>();
  for (const raw of [
    process.env.SUPER_ADMIN_EMAIL,
    process.env.ADMIN_EMAIL,
    process.env.OWNER_EMAIL,
  ]) {
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed && trimmed.includes('@')) emails.add(trimmed);
    }
  }

  try {
    const pool = await getPool();
    if (pool) {
      const [rows] = await pool.execute(
        `SELECT email FROM users WHERE role = 'admin' AND email IS NOT NULL AND email <> ''`,
      );
      if (Array.isArray(rows)) {
        for (const row of rows as any[]) {
          const email = String(row?.email || '').trim().toLowerCase();
          if (email && email.includes('@')) emails.add(email);
        }
      }
    }
  } catch {
    // Non-blocking DB admin email lookup
  }

  return Array.from(emails);
}

/**
 * Send throttled email + owner notification to Super Admin when the Green API
 * pre-warmed instance pool is low or depleted. Immediately alerts when
 * transitioning from `'low'` to `'empty'`.
 */
export async function notifySuperAdminPoolAlert(params: {
  remaining: number;
  merchantId: number;
  reason: 'low' | 'empty';
}): Promise<boolean> {
  const now = Date.now();
  if (lastPoolAlertState) {
    const sameState = lastPoolAlertState.reason === params.reason;
    const withinCooldown = now - lastPoolAlertState.sentAt < POOL_ALERT_COOLDOWN_MS;
    if (sameState && withinCooldown) {
      return false;
    }
  }
  lastPoolAlertState = { reason: params.reason, sentAt: now };

  const isEmpty = params.reason === 'empty' || params.remaining === 0;
  const subject = isEmpty
    ? '[Sari] تنبيه عاجل: نفاد مخزون أرقام واتساب (Green API Pool Empty)'
    : `[Sari] تنبيه: مخزون أرقام واتساب منخفض (${params.remaining} متبقي)`;

  const text = isEmpty
    ? `مخزون أرقام واتساب (whatsapp_instance_pool) فارغ تماماً (0 متاح). طلب التاجر رقم #${params.merchantId} التوصيل وتم تحويله للمراجعة اليدوية. يرجى إضافة instances جديدة من لوحة الإدارة فوراً.`
    : `مخزون أرقام واتساب (whatsapp_instance_pool) أصبح منخفضاً (${params.remaining} متبقي) بعد تخصيص رقم للتاجر #${params.merchantId}. يرجى تزويد المخزون قبل نفاده.`;

  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; line-height: 1.7; color: #111827;">
      <h2 style="color: ${isEmpty ? '#b91c1c' : '#d97706'};">
        ${isEmpty ? '⚠️ نفاد مخزون أرقام واتساب (Green API Pool Empty)' : `⚠️ مخزون أرقام واتساب منخفض (${params.remaining} متبقي)`}
      </h2>
      <p>${text}</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0;" />
      <p dir="ltr" style="color:#4b5563;font-size:13px;">
        <strong>Green API Instance Pool Alert</strong><br/>
        Status: <strong>${isEmpty ? 'EMPTY (0 available)' : `LOW (${params.remaining} available)`}</strong><br/>
        Triggered by Merchant ID: <strong>#${params.merchantId}</strong><br/>
        Action required: Add pre-warmed Green API instances via Admin WhatsApp Pool.
      </p>
    </div>
  `;

  try {
    await notifyOwner({
      title: subject,
      content: text,
    });
  } catch {
    // Owner notification is supplementary to Super Admin email
  }

  const recipients = await resolveSuperAdminEmails();
  if (!recipients.length) return false;

  let anySent = false;
  for (const to of recipients) {
    try {
      const ok = await sendEmail({ to, subject, html });
      if (ok) anySent = true;
    } catch {
      // Continue notifying remaining admins
    }
  }
  return anySent;
}

/**
 * Atomically claim the next available pre-warmed Green API instance from
 * `whatsapp_instance_pool` using `FOR UPDATE SKIP LOCKED`, configure its
 * authenticated webhook settings, and trigger Super Admin alerts if low/empty.
 */
export async function claimPoolInstanceForMerchant(params: {
  merchantId: number;
  webhookUrlBase: string;
}): Promise<ClaimedPoolInstance | null> {
  const pool = await getPool();
  if (!pool) return null;

  const conn = await pool.getConnection();
  let claimedRow: { id: number; instanceId: string; token: string; apiUrl: string } | null = null;
  let remaining = 0;

  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT id, instance_id AS instanceId, token, api_url AS apiUrl
         FROM whatsapp_instance_pool
        WHERE status = 'available'
        ORDER BY id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
    );
    const row = Array.isArray(rows) ? (rows as any[])[0] : undefined;
    if (!row) {
      await conn.commit();
      void notifySuperAdminPoolAlert({ remaining: 0, merchantId: params.merchantId, reason: 'empty' }).catch(() => {});
      return null;
    }

    const [updated] = await conn.execute(
      `UPDATE whatsapp_instance_pool
          SET status = 'assigned',
              assigned_merchant_id = ?,
              assigned_at = UTC_TIMESTAMP(3)
        WHERE id = ? AND status = 'available'`,
      [params.merchantId, row.id],
    );
    if (Number((updated as any)?.affectedRows || 0) !== 1) {
      await conn.rollback();
      return null;
    }

    const [countRows] = await conn.execute(
      `SELECT COUNT(*) AS remaining FROM whatsapp_instance_pool WHERE status = 'available'`,
    );
    remaining = Number((Array.isArray(countRows) ? (countRows as any[])[0]?.remaining : 0) ?? 0);

    await conn.commit();
    claimedRow = {
      id: Number(row.id),
      instanceId: String(row.instanceId),
      token: decryptSecret(String(row.token || '')),
      apiUrl: resolveGreenApiBaseUrl(row.apiUrl),
    };
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  } finally {
    conn.release();
  }

  if (!claimedRow) return null;

  // Configure authenticated webhook settings outside the DB lock
  try {
    const webhookUrl = `${params.webhookUrlBase.replace(/\/+$/, '')}/api/webhooks/greenapi`;
    const webhookToken = deriveGreenWebhookToken(claimedRow.instanceId, claimedRow.token);
    const settingsRes = await fetch(
      `${claimedRow.apiUrl}/waInstance${encodeURIComponent(claimedRow.instanceId)}/setSettings/${encodeURIComponent(claimedRow.token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildGreenApiWebhookSettings({
            webhookUrl,
            webhookUrlToken: `Bearer ${webhookToken}`,
          }),
        ),
        signal: AbortSignal.timeout(12_000),
        redirect: 'error',
      },
    );
    if (!settingsRes.ok) {
      throw new Error(`Pool instance setSettings failed (HTTP ${settingsRes.status})`);
    }
  } catch (settingsErr) {
    // Release the claimed pool row back to available if webhook provisioning failed
    await pool.execute(
      `UPDATE whatsapp_instance_pool
          SET status = 'available',
              assigned_merchant_id = NULL,
              assigned_at = NULL
        WHERE id = ? AND assigned_merchant_id = ? AND status = 'assigned'`,
      [claimedRow.id, params.merchantId],
    ).catch(() => undefined);
    throw settingsErr;
  }

  const lowThreshold = Number(process.env.SARI_WA_POOL_LOW_THRESHOLD || 3);
  const safeThreshold = Number.isSafeInteger(lowThreshold) && lowThreshold >= 0 ? lowThreshold : 3;
  if (remaining <= safeThreshold) {
    void notifySuperAdminPoolAlert({
      remaining,
      merchantId: params.merchantId,
      reason: remaining === 0 ? 'empty' : 'low',
    }).catch(() => {});
  }

  return {
    poolId: claimedRow.id,
    instanceId: claimedRow.instanceId,
    token: claimedRow.token,
    apiUrl: claimedRow.apiUrl,
  };
}

export async function releasePoolInstanceClaim(poolId: number, merchantId: number): Promise<void> {
  const pool = await getPool();
  if (!pool) return;
  await pool.execute(
    `UPDATE whatsapp_instance_pool
        SET status = 'available',
            assigned_merchant_id = NULL,
            assigned_at = NULL
      WHERE id = ? AND assigned_merchant_id = ? AND status = 'assigned'`,
    [poolId, merchantId],
  );
}

export async function getPoolSummary(): Promise<{
  available: number;
  assigned: number;
  retired: number;
  total: number;
}> {
  const pool = await getPool();
  if (!pool) return { available: 0, assigned: 0, retired: 0, total: 0 };
  const [rows] = await pool.execute(
    `SELECT status, COUNT(*) AS cnt FROM whatsapp_instance_pool GROUP BY status`,
  );
  const counts = { available: 0, assigned: 0, retired: 0, total: 0 };
  if (Array.isArray(rows)) {
    for (const row of rows as any[]) {
      const cnt = Number(row?.cnt || 0);
      if (row?.status === 'available') counts.available = cnt;
      else if (row?.status === 'assigned') counts.assigned = cnt;
      else if (row?.status === 'retired') counts.retired = cnt;
      counts.total += cnt;
    }
  }
  return counts;
}

export async function listPoolInstances() {
  const pool = await getPool();
  if (!pool) return [];
  const [rows] = await pool.execute(
    `SELECT id, instance_id AS instanceId, token, api_url AS apiUrl, status,
            assigned_merchant_id AS assignedMerchantId, assigned_at AS assignedAt,
            notes, created_at AS createdAt, updated_at AS updatedAt
       FROM whatsapp_instance_pool
      ORDER BY id DESC
      LIMIT 500`,
  );
  if (!Array.isArray(rows)) return [];
  return (rows as any[]).map(row => ({
    id: Number(row.id),
    instanceId: String(row.instanceId),
    tokenMasked: maskCredential(decryptSecret(String(row.token || ''))) || '***',
    apiUrl: String(row.apiUrl),
    status: row.status as 'available' | 'assigned' | 'retired',
    assignedMerchantId: row.assignedMerchantId ? Number(row.assignedMerchantId) : null,
    assignedAt: row.assignedAt ?? null,
    notes: row.notes ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

export async function addPoolInstances(
  entries: Array<{ instanceId: string; token: string; apiUrl?: string; notes?: string }>,
): Promise<{ added: number; skippedDuplicates: number }> {
  const pool = await getPool();
  if (!pool) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });

  let added = 0;
  let skippedDuplicates = 0;

  for (const entry of entries) {
    const instanceId = String(entry.instanceId || '').trim();
    const rawToken = String(entry.token || '').trim();
    if (!/^\d{5,30}$/.test(instanceId) || !rawToken) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `Invalid pool entry for instanceId: ${instanceId || 'empty'}` });
    }
    const safeApiUrl = assertStrictGreenApiUrl(entry.apiUrl?.trim() || 'https://api.green-api.com');
    const encryptedToken = encryptSecret(rawToken);
    const notes = entry.notes ? String(entry.notes).trim().slice(0, 255) : null;

    const [activeExisting] = await pool.execute(
      `SELECT id FROM whatsapp_instances WHERE instance_id = ? LIMIT 1`,
      [instanceId],
    );
    if (Array.isArray(activeExisting) && activeExisting.length > 0) {
      skippedDuplicates += 1;
      continue;
    }

    const [res] = await pool.execute(
      `INSERT IGNORE INTO whatsapp_instance_pool (instance_id, token, api_url, status, notes)
       VALUES (?, ?, ?, 'available', ?)`,
      [instanceId, encryptedToken, safeApiUrl, notes],
    );
    if (Number((res as any)?.affectedRows || 0) === 1) {
      added += 1;
    } else {
      skippedDuplicates += 1;
    }
  }

  return { added, skippedDuplicates };
}

export async function retirePoolInstance(id: number): Promise<{ success: true }> {
  const pool = await getPool();
  if (!pool) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });
  const [res] = await pool.execute(
    `UPDATE whatsapp_instance_pool SET status = 'retired' WHERE id = ?`,
    [id],
  );
  if (Number((res as any)?.affectedRows || 0) === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Pool instance not found' });
  }
  return { success: true };
}

/**
 * Cleanly recycle an assigned/retired pool instance back to `'available'`:
 * MUST log out of WhatsApp, wipe webhook settings, and verify `notAuthorized`
 * before making the instance available for another tenant.
 */
export async function recyclePoolInstance(id: number): Promise<{ success: true }> {
  const pool = await getPool();
  if (!pool) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });

  const [rows] = await pool.execute(
    `SELECT id, instance_id AS instanceId, token, api_url AS apiUrl
       FROM whatsapp_instance_pool
      WHERE id = ?
      LIMIT 1`,
    [id],
  );
  const row = Array.isArray(rows) ? (rows as any[])[0] : undefined;
  if (!row) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Pool instance not found' });
  }

  const instanceId = String(row.instanceId);
  const token = decryptSecret(String(row.token || ''));
  const apiUrl = resolveGreenApiBaseUrl(row.apiUrl);

  // 1. Force logout from WhatsApp session
  await fetch(
    `${apiUrl}/waInstance${encodeURIComponent(instanceId)}/logout/${encodeURIComponent(token)}`,
    { method: 'GET', signal: AbortSignal.timeout(10_000), redirect: 'error' },
  ).catch(() => null);

  // 2. Wipe webhook URL & token settings
  await fetch(
    `${apiUrl}/waInstance${encodeURIComponent(instanceId)}/setSettings/${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhookUrl: '', webhookUrlToken: '' }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    },
  );

  // 3. Verify state is explicitly `notAuthorized` before returning to pool
  const stateRes = await fetch(
    `${apiUrl}/waInstance${encodeURIComponent(instanceId)}/getStateInstance/${encodeURIComponent(token)}`,
    { method: 'GET', signal: AbortSignal.timeout(10_000), redirect: 'error' },
  );
  if (!stateRes.ok) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Could not verify Green API logout state before recycling' });
  }
  const stateData = (await stateRes.json().catch(() => null)) as { stateInstance?: string } | null;
  if (stateData?.stateInstance !== 'notAuthorized') {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Cannot recycle instance while state is "${stateData?.stateInstance || 'unknown'}" (expected notAuthorized)`,
    });
  }

  await pool.execute(
    `UPDATE whatsapp_instance_pool
        SET status = 'available',
            assigned_merchant_id = NULL,
            assigned_at = NULL
      WHERE id = ?`,
    [id],
  );

  return { success: true };
}

/**
 * Reclaim pool instances that were assigned to a merchant more than `maxAgeHours` ago
 * but never activated into `whatsapp_instances` (abandoned QR/pairing), cleanly
 * recycling them after logout + webhook wipe + verified `notAuthorized`.
 */
export async function reclaimExpiredAssignedPoolInstances(maxAgeHours = 3): Promise<{
  checked: number;
  recycled: number;
}> {
  const summary = { checked: 0, recycled: 0 };
  const hours = Number.isFinite(maxAgeHours) && maxAgeHours >= 1 ? Math.floor(maxAgeHours) : 3;
  const pool = await getPool();
  if (!pool) return summary;

  const [rows] = await pool.execute(
    `SELECT wip.id, wip.instance_id AS instanceId, wip.assigned_merchant_id AS merchantId
       FROM whatsapp_instance_pool wip
       LEFT JOIN whatsapp_instances wi ON wi.instance_id = wip.instance_id
      WHERE wip.status = 'assigned'
        AND wip.assigned_at IS NOT NULL
        AND wip.assigned_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? HOUR)
        AND wi.id IS NULL
      LIMIT 30`,
    [hours],
  );
  const candidates = Array.isArray(rows) ? (rows as any[]) : [];
  for (const row of candidates) {
    summary.checked += 1;
    try {
      await recyclePoolInstance(Number(row.id));
      await pool.execute(
        `UPDATE whatsapp_requests
            SET status = 'rejected',
                rejection_reason = 'pool_instance_expired',
                updated_at = UTC_TIMESTAMP()
          WHERE instance_id = ? AND status = 'approved'`,
        [String(row.instanceId)],
      ).catch(() => undefined);
      summary.recycled += 1;
    } catch {
      // Non-blocking per row (e.g., if already authorized or unreachable)
    }
  }
  return summary;
}
