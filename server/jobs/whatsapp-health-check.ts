/**
 * WhatsApp Instance Health Check Job
 *
 * Runs every five minutes. A definitive disconnect opens one durable incident
 * with at most two merchant alert cycles: immediately and once after 24 hours.
 * The incident stops producing alerts after 48 hours and closes on recovery.
 */

import { notifyOwner } from '../_core/notification';
import { sendMerchantWhatsApp } from '../channels/whatsapp/service';
import { getWhatsAppProvider } from '../channels/whatsapp/providers';
import type { WhatsAppProviderConfig, WhatsAppProviderKind } from '../channels/whatsapp/types';
import { decryptSecret } from '../security/secrets';
import { deriveGreenWebhookToken } from '../channels/whatsapp/green-webhook-token';
import { buildGreenApiWebhookSettings, resolveGreenApiBaseUrl } from '../whatsapp/green-api-safety';
import {
  reserveWhatsAppDisconnectAlert,
  resolveWhatsAppDisconnectIncident,
} from './whatsapp-disconnect-incidents';
import {
  chooseHealthyAlertSender,
  classifyWhatsAppHealth,
  disconnectAlertMessage,
} from './whatsapp-disconnect-policy';
import { sendWhatsAppDisconnectEmail } from './whatsapp-disconnect-email';

const HEALTH_CHECK_LOCK_NAME = 'sari:whatsapp_health_check';
const HEALTH_CHECK_CONCURRENCY = 8;
const HEALTH_CHECK_BUDGET_MS = 240_000;
const WEBHOOK_HEAL_INTERVAL_MS = 60 * 60 * 1000;

let healthCheckRunning = false;

type ProbedInstance = {
  instance: any;
  classification: ReturnType<typeof classifyWhatsAppHealth>;
  detail: string;
};

type AlertSenderRoute = {
  instance: any;
  sendingMerchantId: number;
};

type MerchantTarget = {
  id: number;
  userId: number;
  businessName: string;
  phone: string | null;
  emergencyPhone?: string | null;
};

function providerConfig(instance: any): WhatsAppProviderConfig {
  return {
    provider: (instance.provider || 'green_api') as WhatsAppProviderKind,
    instanceId: String(instance.instanceId || ''),
    token: String(instance.token || ''),
    apiUrl: instance.apiUrl,
    phoneNumberId: instance.phoneNumberId,
    providerAccountId: instance.providerAccountId,
  };
}

function reconnectUrl(): string {
  try {
    const origin = new URL(process.env.VITE_APP_URL || 'https://sary.live');
    if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Unsafe URL');
    return new URL('/merchant/whatsapp-instances', origin.origin).toString();
  } catch {
    return 'https://sary.live/merchant/whatsapp-instances';
  }
}

async function probeInstance(instance: any): Promise<ProbedInstance> {
  const provider = getWhatsAppProvider((instance.provider || 'green_api') as WhatsAppProviderKind);
  const result = await provider.health(providerConfig(instance));
  return {
    instance,
    classification: classifyWhatsAppHealth(result),
    detail: String(result.detail || 'unknown').slice(0, 100),
  };
}

function configuredPositiveId(name: string): number | null {
  const value = process.env[name]?.trim();
  if (!value) return null;
  if (!/^\d{1,10}$/.test(value)) throw new Error(`${name} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

async function configuredPlatformAlertSender(
  getWhatsAppInstanceById: (id: number) => Promise<any>,
): Promise<AlertSenderRoute | null> {
  const instanceRecordId = configuredPositiveId('SARI_ALERT_WHATSAPP_INSTANCE_ID');
  const sendingMerchantId = configuredPositiveId('SARI_ALERT_WHATSAPP_MERCHANT_ID');
  if (!instanceRecordId && !sendingMerchantId) return null;
  if (!instanceRecordId || !sendingMerchantId) {
    throw new Error('Both SARI_ALERT_WHATSAPP_INSTANCE_ID and SARI_ALERT_WHATSAPP_MERCHANT_ID are required');
  }

  const instance = await getWhatsAppInstanceById(instanceRecordId);
  if (!instance || instance.merchantId !== sendingMerchantId || instance.status !== 'active') {
    throw new Error('Configured platform WhatsApp alert sender is unavailable or ownership-mismatched');
  }
  const probe = await probeInstance(instance);
  if (probe.classification !== 'healthy') {
    throw new Error(`Configured platform WhatsApp alert sender is not healthy (${probe.detail})`);
  }
  return { instance, sendingMerchantId };
}

async function dispatchDisconnectAlert(params: {
  merchant: MerchantTarget;
  instance: any;
  healthyInstances: any[];
  detail: string;
  getPlatformSender: () => Promise<AlertSenderRoute | null>;
  getUserById: (id: number) => Promise<any>;
  createNotification: (input: any) => Promise<any>;
  allowInactive?: boolean;
}): Promise<void> {
  const { merchant, instance, healthyInstances, detail, getPlatformSender, getUserById, createNotification } = params;
  const reservation = await reserveWhatsAppDisconnectAlert({
    merchantId: merchant.id,
    instanceId: instance.id,
    allowInactive: params.allowInactive,
  });
  if (!reservation) return;

  const phoneNumber = instance.phoneNumber || String(instance.instanceId);
  const stageLabel = reservation.sequence === 1 ? 'التنبيه الأول' : 'التذكير الأخير';
  const notificationBody = reservation.sequence === 1
    ? `رقم الواتساب ${phoneNumber} بحاجة لإعادة الربط. سنرسل تذكيرًا أخيرًا بعد 24 ساعة إذا استمر الانقطاع.`
    : `رقم الواتساب ${phoneNumber} ما زال غير متصل. هذا التذكير الأخير ضمن نافذة 48 ساعة.`;

  try {
    await createNotification({
      userId: merchant.userId,
      type: 'error',
      title: `⚠️ واتساب غير متصل — ${stageLabel}`,
      message: notificationBody,
      link: '/merchant/whatsapp-instances',
    });
  } catch (error: any) {
    console.error('[WhatsApp Health] In-app alert failed', {
      merchantId: merchant.id,
      incidentId: reservation.incidentId,
      error: String(error?.message || 'unknown').slice(0, 200),
    });
  }

  try {
    const merchantUser = await getUserById(merchant.userId);
    if (merchantUser?.email) {
      const emailSent = await sendWhatsAppDisconnectEmail(
        merchantUser.email,
        merchant.businessName,
        phoneNumber,
        detail,
        { sequence: reservation.sequence, detectedAt: reservation.detectedAt },
      );
      if (!emailSent) {
        console.warn('[WhatsApp Health] Email alert was rejected', {
          merchantId: merchant.id,
          incidentId: reservation.incidentId,
        });
      }
    }
  } catch (error: any) {
    console.error('[WhatsApp Health] Email alert failed', {
      merchantId: merchant.id,
      incidentId: reservation.incidentId,
      error: String(error?.message || 'unknown').slice(0, 200),
    });
  }

  const recipientPhone = merchant.emergencyPhone || merchant.phone;
  const merchantSender = chooseHealthyAlertSender(healthyInstances, instance.id, recipientPhone);
  let senderRoute: AlertSenderRoute | null = merchantSender
    ? { instance: merchantSender, sendingMerchantId: merchant.id }
    : null;
  if (!senderRoute && recipientPhone) {
    const configuredSender = await getPlatformSender();
    const safeConfiguredSender = configuredSender
      ? chooseHealthyAlertSender([configuredSender.instance], instance.id, recipientPhone)
      : null;
    if (configuredSender && safeConfiguredSender) {
      senderRoute = { instance: safeConfiguredSender, sendingMerchantId: configuredSender.sendingMerchantId };
    }
  }
  if (senderRoute && recipientPhone) {
    try {
      const delivery = await sendMerchantWhatsApp({
        merchantId: senderRoute.sendingMerchantId,
        instanceRecordId: senderRoute.instance.id,
        to: recipientPhone,
        kind: 'text',
        text: disconnectAlertMessage({
          businessName: merchant.businessName,
          phoneNumber,
          sequence: reservation.sequence,
          reconnectUrl: reconnectUrl(),
        }),
        idempotencyKey: `whatsapp-disconnect:${reservation.incidentId}:${reservation.sequence}`,
      });
      if (!delivery.accepted) {
        console.warn('[WhatsApp Health] Alternate WhatsApp alert was rejected', {
          merchantId: merchant.id,
          incidentId: reservation.incidentId,
          errorCode: delivery.errorCode,
        });
      }
    } catch (error: any) {
      console.error('[WhatsApp Health] Alternate WhatsApp alert failed', {
        merchantId: merchant.id,
        incidentId: reservation.incidentId,
        error: String(error?.message || 'unknown').slice(0, 200),
      });
    }
  } else {
    console.info('[WhatsApp Health] WhatsApp alert channel unavailable; email and in-app retained', {
      merchantId: merchant.id,
      incidentId: reservation.incidentId,
    });
  }

  try {
    await notifyOwner({
      title: `⚠️ واتساب مفصول — ${merchant.businessName}`,
      content: `${stageLabel}: مثيل واتساب للتاجر ${merchant.businessName} (ID: ${merchant.id}) بحالة "${detail}".`,
    });
  } catch {
    // The merchant channels above are independent of the owner channel.
  }
}

function makePlatformSenderLoader(getWhatsAppInstanceById: (id: number) => Promise<any>) {
  let platformSenderLoaded = false;
  let platformSender: AlertSenderRoute | null = null;
  return async (): Promise<AlertSenderRoute | null> => {
    if (platformSenderLoaded) return platformSender;
    platformSenderLoaded = true;
    try {
      platformSender = await configuredPlatformAlertSender(getWhatsAppInstanceById);
    } catch (error: any) {
      console.error('[WhatsApp Health] Platform alert sender configuration failed', {
        error: String(error?.message || 'unknown').slice(0, 200),
      });
    }
    return platformSender;
  };
}

function shouldVerifyWebhook(webhookLastVerifiedAt: unknown, hasOpenIncident: boolean): boolean {
  if (hasOpenIncident) return true;
  if (!webhookLastVerifiedAt) return true;
  const raw = webhookLastVerifiedAt instanceof Date
    ? webhookLastVerifiedAt.getTime()
    : Date.parse(
        typeof webhookLastVerifiedAt === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(webhookLastVerifiedAt) && !/[Z+-]\d{2}:?\d{2}$/i.test(webhookLastVerifiedAt)
          ? `${webhookLastVerifiedAt.replace(' ', 'T')}Z`
          : String(webhookLastVerifiedAt),
      );
  if (!Number.isFinite(raw)) return true;
  return Date.now() - raw >= WEBHOOK_HEAL_INTERVAL_MS;
}

/**
 * Verify Green API webhook URL, token, and required event flags via `fetch`
 * and auto-repair via `setSettings` if drifted.
 */
export async function verifyAndHealGreenApiWebhook(
  instance: {
    id: number;
    merchantId: number;
    provider?: string;
    instanceId: string;
    token: string;
    apiUrl?: string | null;
  },
  pool?: any,
): Promise<{ checked: boolean; healed: boolean }> {
  if ((instance.provider || 'green_api') !== 'green_api' || !instance.instanceId || !instance.token) {
    return { checked: false, healed: false };
  }

  const baseUrl = resolveGreenApiBaseUrl(instance.apiUrl);
  const expectedWebhookUrl = `${(process.env.VITE_APP_URL || 'https://sary.live').replace(/\/+$/, '')}/api/webhooks/greenapi`;
  const derivedToken = deriveGreenWebhookToken(instance.instanceId, instance.token);
  const expectedWebhookToken = `Bearer ${derivedToken}`;

  const getRes = await fetch(
    `${baseUrl}/waInstance${encodeURIComponent(instance.instanceId)}/getSettings/${encodeURIComponent(instance.token)}`,
    { method: 'GET', signal: AbortSignal.timeout(10_000), redirect: 'error' },
  );
  if (!getRes.ok) {
    return { checked: false, healed: false };
  }

  const settings = (await getRes.json().catch(() => null)) as Record<string, any> | null;
  if (!settings || typeof settings !== 'object') {
    return { checked: false, healed: false };
  }

  const drifted = settings.webhookUrl !== expectedWebhookUrl
    || settings.webhookUrlToken !== expectedWebhookToken
    || settings.incomingWebhook !== 'yes'
    || settings.outgoingWebhook !== 'yes'
    || settings.outgoingMessageWebhook !== 'yes'
    || settings.stateWebhook !== 'yes'
    || settings.statusInstanceWebhook !== 'yes';

  let healed = false;
  if (drifted) {
    const setRes = await fetch(
      `${baseUrl}/waInstance${encodeURIComponent(instance.instanceId)}/setSettings/${encodeURIComponent(instance.token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildGreenApiWebhookSettings({
            webhookUrl: expectedWebhookUrl,
            webhookUrlToken: expectedWebhookToken,
          }),
        ),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      },
    );
    if (!setRes.ok) {
      return { checked: true, healed: false };
    }
    const setData = (await setRes.json().catch(() => null)) as { saveSettings?: boolean } | null;
    if (setData && setData.saveSettings === false) {
      return { checked: true, healed: false };
    }
    healed = true;
    console.warn('[WhatsApp Health] Auto-healed drifted Green API webhook settings', {
      merchantId: instance.merchantId,
      instanceRecordId: instance.id,
      instanceId: instance.instanceId,
    });
  }

  if (pool) {
    try {
      if (healed) {
        const { hashGreenWebhookToken } = await import('../webhooks/greenapi-auth');
        const tokenHash = hashGreenWebhookToken(derivedToken);
        await pool.execute(
          `UPDATE whatsapp_instances
              SET webhook_last_verified_at = UTC_TIMESTAMP(3),
                  webhook_url = ?,
                  webhook_token_hash = ?
            WHERE id = ?`,
          [expectedWebhookUrl, tokenHash, instance.id],
        );
      } else {
        await pool.execute(
          `UPDATE whatsapp_instances
              SET webhook_last_verified_at = UTC_TIMESTAMP(3)
            WHERE id = ?`,
          [instance.id],
        );
      }
    } catch {
      // Safe when running against pre-0213 test fixtures
    }
  }

  return { checked: true, healed };
}

/**
 * Webhook-triggered state transition handler for immediate disconnect alerting
 * and recovery resolution without waiting up to 5 minutes for the cron poll.
 */
async function restoreInstanceActiveOnRecovery(merchantId: number, instance: any): Promise<void> {
  if (!instance?.id || instance.status !== 'inactive') return;
  if (instance.expiresAt && new Date(instance.expiresAt).getTime() <= Date.now()) return;
  try {
    const dbMod = await import('../db');
    if (typeof dbMod.getMerchantById === 'function') {
      const merchant = await dbMod.getMerchantById(merchantId);
      if (!merchant || (merchant as any).status === 'suspended') return;
    } else if (instance.merchantStatus === 'suspended') {
      return;
    }
    if (typeof dbMod.updateWhatsAppInstance === 'function') {
      await dbMod.updateWhatsAppInstance(instance.id, { status: 'active' });
    }
  } catch (err) {
    console.warn('[WhatsApp Health] Could not restore instance status to active on recovery', {
      merchantId,
      instanceRecordId: instance.id,
      error: err instanceof Error ? err.message : 'unknown_error',
    });
  }
}

export async function handleWebhookDisconnectStateChange(params: {
  merchantId: number;
  instance: any;
  stateInstance: string;
}): Promise<void> {
  const { merchantId, instance, stateInstance } = params;
  if (!instance?.id || !merchantId) return;

  if (stateInstance === 'authorized') {
    const hadOpenIncident = await resolveWhatsAppDisconnectIncident({ merchantId, instanceId: instance.id });
    if (hadOpenIncident) {
      await restoreInstanceActiveOnRecovery(merchantId, instance);
    }
    return;
  }

  if (stateInstance !== 'notAuthorized' && stateInstance !== 'blocked') {
    return;
  }

  try {
    const {
      getMerchantById,
      getWhatsAppInstancesByMerchantId,
      getWhatsAppInstanceById,
      getUserById,
      createNotification,
    } = await import('../db');

    const merchant = await getMerchantById(merchantId);
    if (!merchant) return;

    // Live provider verification before firing alerts
    let detail = stateInstance;
    try {
      const liveProbe = await probeInstance(instance);
      if (liveProbe.classification === 'healthy') {
        const hadOpenIncident = await resolveWhatsAppDisconnectIncident({ merchantId, instanceId: instance.id });
        if (hadOpenIncident) {
          await restoreInstanceActiveOnRecovery(merchantId, instance);
        }
        return;
      }
      if (liveProbe.classification === 'disconnected') {
        detail = liveProbe.detail;
      }
    } catch {
      // Keep webhook-reported state if live health probe fails transiently
    }

    const healthyInstances: any[] = [];
    try {
      const siblingInstances = await getWhatsAppInstancesByMerchantId(merchantId);
      const candidates = siblingInstances.filter(
        (candidate: any) =>
          candidate.id !== instance.id
          && candidate.status === 'active'
          && candidate.instanceId
          && candidate.token,
      );
      for (const candidate of candidates) {
        try {
          const probe = await probeInstance(candidate);
          if (probe.classification === 'healthy') {
            healthyInstances.push(candidate);
          }
        } catch {
          // Skip unhealthy/unreachable sibling candidate
        }
      }
    } catch {
      // Non-blocking: fall back to platform sender or email/in-app
    }

    const getPlatformSender = makePlatformSenderLoader(getWhatsAppInstanceById);
    await dispatchDisconnectAlert({
      merchant: {
        id: merchant.id,
        userId: merchant.userId,
        businessName: merchant.businessName,
        phone: merchant.phone,
        emergencyPhone: (merchant as any).emergencyPhone,
      },
      instance,
      healthyInstances,
      detail,
      getPlatformSender,
      getUserById,
      createNotification,
      allowInactive: true,
    });
  } catch (error: any) {
    console.error('[WhatsApp Health] Webhook disconnect evaluation failed', {
      merchantId,
      instanceRecordId: instance?.id,
      stateInstance,
      error: String(error?.message || 'unknown').slice(0, 200),
    });
  }
}

export async function checkWhatsAppHealth(): Promise<{
  checked: number;
  healthy: number;
  disconnected: number;
  errors: number;
}> {
  const stats = { checked: 0, healthy: 0, disconnected: 0, errors: 0 };
  if (healthCheckRunning) {
    console.warn('[WhatsApp Health] Overlapping run skipped (in-process guard)');
    return stats;
  }
  healthCheckRunning = true;

  let lockConn: any = null;
  let lockAcquired = false;

  try {
    const {
      getPool,
      getWhatsAppInstanceById,
      getUserById,
      createNotification,
    } = await import('../db');

    const pool = await getPool();
    if (!pool) return stats;

    lockConn = await pool.getConnection();
    const [lockRows] = await lockConn.execute('SELECT GET_LOCK(?, 0) AS acquired', [HEALTH_CHECK_LOCK_NAME]);
    if (Number((lockRows as any[])?.[0]?.acquired) !== 1) {
      console.warn('[WhatsApp Health] Overlapping run skipped (MySQL lock busy)');
      return stats;
    }
    lockAcquired = true;

    const [rows] = await pool.execute(
      `SELECT DISTINCT
              wi.id,
              wi.merchant_id AS merchantId,
              wi.provider,
              wi.instance_id AS instanceId,
              wi.token,
              wi.api_url AS apiUrl,
              wi.phone_number_id AS phoneNumberId,
              wi.provider_account_id AS providerAccountId,
              wi.phone_number AS phoneNumber,
              wi.status,
              wi.is_primary AS isPrimary,
              wi.expires_at AS expiresAt,
              wi.webhook_last_verified_at AS webhookLastVerifiedAt,
              EXISTS(
                SELECT 1
                  FROM whatsapp_disconnect_incidents wdi_open
                 WHERE wdi_open.instance_id = wi.id
                   AND wdi_open.merchant_id = wi.merchant_id
                   AND wdi_open.resolved_at IS NULL
              ) AS hasOpenIncident,
              m.userId AS merchantUserId,
              m.status AS merchantStatus,
              m.businessName AS merchantBusinessName,
              m.phone AS merchantPhone,
              m.emergency_phone AS merchantEmergencyPhone
         FROM whatsapp_instances wi
         INNER JOIN merchants m ON m.id = wi.merchant_id
        WHERE wi.instance_id <> ''
          AND wi.token <> ''
          AND (
            wi.status = 'active'
            OR EXISTS (
              SELECT 1
                FROM whatsapp_disconnect_incidents wdi
               WHERE wdi.instance_id = wi.id
                 AND wdi.merchant_id = wi.merchant_id
                 AND wdi.resolved_at IS NULL
            )
          )
        ORDER BY wi.merchant_id ASC, wi.id ASC`,
    );

    const targets = Array.isArray(rows) ? (rows as any[]) : [];
    if (!targets.length) return stats;

    const getPlatformSender = makePlatformSenderLoader(getWhatsAppInstanceById);
    const startedAt = Date.now();

    type TargetItem = { merchant: MerchantTarget; instance: any };
    const items: TargetItem[] = targets.map(row => ({
      merchant: {
        id: Number(row.merchantId),
        userId: Number(row.merchantUserId),
        businessName: String(row.merchantBusinessName || ''),
        phone: row.merchantPhone ?? null,
        emergencyPhone: row.merchantEmergencyPhone ?? null,
      },
      instance: {
        id: Number(row.id),
        merchantId: Number(row.merchantId),
        provider: row.provider || 'green_api',
        instanceId: String(row.instanceId || ''),
        token: decryptSecret(String(row.token || '')),
        apiUrl: row.apiUrl,
        phoneNumberId: row.phoneNumberId,
        providerAccountId: row.providerAccountId,
        phoneNumber: row.phoneNumber,
        status: row.status,
        isPrimary: row.isPrimary,
        expiresAt: row.expiresAt ?? null,
        merchantStatus: row.merchantStatus ?? null,
        webhookLastVerifiedAt: row.webhookLastVerifiedAt ?? null,
        hasOpenIncident: Number(row.hasOpenIncident) === 1,
      },
    }));

    const merchantResults = new Map<number, { merchant: MerchantTarget; probes: ProbedInstance[] }>();
    let cursor = 0;

    const worker = async () => {
      while (cursor < items.length) {
        if (Date.now() - startedAt >= HEALTH_CHECK_BUDGET_MS) {
          break;
        }
        const idx = cursor++;
        if (idx >= items.length) break;
        const { merchant, instance } = items[idx];

        stats.checked += 1;
        let bucket = merchantResults.get(merchant.id);
        if (!bucket) {
          bucket = { merchant, probes: [] };
          merchantResults.set(merchant.id, bucket);
        }

        try {
          const probe = await probeInstance(instance);
          bucket.probes.push(probe);
          if (probe.classification === 'healthy') {
            stats.healthy += 1;
            const hadOpenIncident = await resolveWhatsAppDisconnectIncident({ merchantId: merchant.id, instanceId: instance.id });
            if (hadOpenIncident && instance.status === 'inactive') {
              await restoreInstanceActiveOnRecovery(merchant.id, instance);
            }
            if (shouldVerifyWebhook(instance.webhookLastVerifiedAt, Boolean(instance.hasOpenIncident))) {
              await verifyAndHealGreenApiWebhook(instance, pool).catch(() => undefined);
            }
          } else if (probe.classification === 'disconnected') {
            stats.disconnected += 1;
          } else {
            stats.errors += 1;
            console.warn('[WhatsApp Health] Transient provider health failure', {
              merchantId: merchant.id,
              instanceRecordId: instance.id,
              detail: probe.detail,
            });
          }
        } catch (error: any) {
          stats.errors += 1;
          console.error('[WhatsApp Health] Instance probe failed', {
            merchantId: merchant.id,
            instanceRecordId: instance.id,
            error: String(error?.message || 'unknown').slice(0, 200),
          });
        }
      }
    };

    const workerCount = Math.min(HEALTH_CHECK_CONCURRENCY, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (cursor < items.length) {
      console.warn('[WhatsApp Health] Health check budget reached before finishing all instances', {
        checked: stats.checked,
        total: items.length,
        budgetMs: HEALTH_CHECK_BUDGET_MS,
      });
    }

    for (const { merchant, probes } of Array.from(merchantResults.values())) {
      try {
        const healthyInstances = probes
          .filter(probe => probe.classification === 'healthy')
          .map(probe => probe.instance);

        for (const probe of probes.filter(item => item.classification === 'disconnected')) {
          await dispatchDisconnectAlert({
            merchant,
            instance: probe.instance,
            healthyInstances,
            detail: probe.detail,
            getPlatformSender,
            getUserById,
            createNotification,
          });
        }
      } catch (error: any) {
        stats.errors += 1;
        console.error('[WhatsApp Health] Merchant alert cycle failed', {
          merchantId: merchant.id,
          error: String(error?.message || 'unknown').slice(0, 200),
        });
      }
    }

    console.log('[WhatsApp Health] Check complete', stats);
    return stats;
  } catch (error) {
    console.error('[WhatsApp Health] Fatal error:', error);
    return stats;
  } finally {
    if (lockConn) {
      if (lockAcquired) {
        await lockConn.execute('SELECT RELEASE_LOCK(?)', [HEALTH_CHECK_LOCK_NAME]).catch(() => undefined);
      }
      lockConn.release();
    }
    healthCheckRunning = false;
  }
}
