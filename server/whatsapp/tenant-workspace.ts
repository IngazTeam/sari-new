import { TRPCError } from '@trpc/server';
import { eq, desc } from 'drizzle-orm';
import { whatsappConnectionRequests } from '../../drizzle/schema';
import {
  getDb,
  getWhatsAppRequestsByMerchantId,
  getWhatsAppInstancesByMerchantId,
  getMerchantCurrentSubscription,
  getSubscriptionPlanById,
  getWhatsAppConnectionRequestById,
  getWhatsAppRequestById,
  getWhatsAppInstanceByInstanceId,
  getWhatsAppInstanceById,
  getActiveInstanceByPhoneNumber,
  updateWhatsAppInstance,
  createWhatsAppInstance,
  updateWhatsAppConnectionRequest,
  completeWhatsAppRequest,
} from '../db';
import { deriveGreenWebhookToken } from '../channels/whatsapp/green-webhook-token';
import { hashGreenWebhookToken } from '../webhooks/greenapi-auth';
import { buildGreenApiWebhookSettings } from './green-api-safety';
import { canonicalWhatsAppPhoneDigits } from '../channels/whatsapp/instance-ownership';
import { reserveApiRateLimit } from '../api/distributed-rate-limit';
import { isGreenPartnerConfigured, createPartnerInstance, deletePartnerInstance } from '../channels/whatsapp/green-partner';
import { claimPoolInstanceForMerchant, notifySuperAdminPoolAlert, releasePoolInstanceClaim } from '../channels/whatsapp/instance-pool';
import { TRIAL_USAGE_LIMITS } from '../../shared/subscription-usage';

export type RequestSource = 'current' | 'legacy';
export type RequestRef = { requestId: number; source: RequestSource };
const failed = () => new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Could not verify WhatsApp. Retry without changing the connection.' });

export async function listWorkspaceRequests(merchantId: number) {
  const store = await getDb();
  if (!store) throw failed();
  const [current, legacy] = await Promise.all([
    getWhatsAppRequestsByMerchantId(merchantId),
    store.select({ id: whatsappConnectionRequests.id, status: whatsappConnectionRequests.status,
      phoneNumber: whatsappConnectionRequests.fullNumber, createdAt: whatsappConnectionRequests.createdAt,
      rejectionReason: whatsappConnectionRequests.rejectionReason }).from(whatsappConnectionRequests)
      .where(eq(whatsappConnectionRequests.merchantId, merchantId)).orderBy(desc(whatsappConnectionRequests.createdAt)),
  ]);
  // Explicit projections: QR codes, credentials, provider IDs and admin notes stay server-side.
  return [
    ...current.map(r => ({ id: r.id, source: 'current' as const, status: r.status, phoneNumber: r.phoneNumber, createdAt: r.createdAt, rejectionReason: r.rejectionReason })),
    ...legacy.map(r => ({ ...r, source: 'legacy' as const, status: r.status === 'connected' ? 'completed' as const : r.status })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
}

export async function workspaceUsage(merchantId: number) {
  const [instances, subscription] = await Promise.all([getWhatsAppInstancesByMerchantId(merchantId), getMerchantCurrentSubscription(merchantId)]);
  const isPlanlessTrial = subscription?.status === 'trial' && !subscription.planId;
  const plan = subscription?.planId ? await getSubscriptionPlanById(subscription.planId) : null;
  const known = !subscription || isPlanlessTrial || (!!plan && Number.isSafeInteger(plan.maxWhatsAppNumbers) && plan.maxWhatsAppNumbers >= 0);
  const max = !known ? null : isPlanlessTrial ? TRIAL_USAGE_LIMITS.maxWhatsAppNumbers : plan?.maxWhatsAppNumbers ?? 0;
  return { current: instances.filter(i => i.status === 'active').length, total: instances.length, max,
    remaining: max === null ? null : Math.max(0, max - instances.length),
    percentage: max === null ? null : max === 0 ? (instances.length ? 100 : 0) : Math.min(100, instances.length / max * 100),
    known, planName: isPlanlessTrial ? 'trial' : (plan?.name ?? '') };
}

async function ownedRequest(merchantId: number, ref: RequestRef) {
  const r = ref.source === 'legacy' ? await getWhatsAppConnectionRequestById(ref.requestId) : await getWhatsAppRequestById(ref.requestId);
  if (!r || r.merchantId !== merchantId) throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found' });
  if (!['approved', 'connected', 'completed'].includes(r.status)) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Request is not approved' });
  const token = 'apiToken' in r ? r.apiToken : r.token;
  if (!r.instanceId || !token) throw failed();
  const existing = await getWhatsAppInstanceByInstanceId(r.instanceId);
  if (existing && (existing.merchantId !== merchantId || existing.provider !== 'green_api')) throw new TRPCError({ code: 'CONFLICT', message: 'Connection identity conflict' });
  return { request: r, credentials: { instanceId: r.instanceId, token, apiUrl: r.apiUrl }, existing };
}

type Credentials = { instanceId: string; token: string; apiUrl?: string | null };
async function greenRequest(credentials: Credentials, method: string, body?: Record<string, unknown>): Promise<unknown> {
  try {
    const url = new URL(credentials.apiUrl || 'https://api.green-api.com');
    const allowed = ['api.green-api.com', 'api.greenapi.com'].some(h => url.hostname === h || url.hostname.endsWith(`.${h}`));
    if (!allowed || url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash || !/^\d{5,30}$/.test(credentials.instanceId)) throw failed();
    const result = await fetch(`${url.origin}/waInstance${credentials.instanceId}/${method}/${encodeURIComponent(credentials.token)}`, {
      signal: AbortSignal.timeout(15000), redirect: 'error',
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    if (!result.ok) throw failed();
    return await result.json();
  } catch { throw failed(); }
}

export async function greenWorkspaceCall(credentials: Credentials, method: 'qr' | 'getStateInstance' | 'getSettings' | 'logout' | 'setSettings' | 'getAuthorizationCode', body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const data = await greenRequest(credentials, method, body);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw failed();
  return data as Record<string, unknown>;
}

/** GET lists chats; POST retrieves the latest available 50 messages of one personal chat. */
export async function greenHistoryCall(credentials: Credentials, chatId?: string): Promise<unknown[]> {
  if (chatId !== undefined && !/^\d{7,15}@c\.us$/.test(chatId)) throw failed();
  const data = await greenRequest(credentials, chatId === undefined ? 'getChats' : 'getChatHistory', chatId === undefined ? undefined : { chatId, count: 50 });
  if (!Array.isArray(data)) throw failed();
  return data;
}

export async function workspaceQR(merchantId: number, ref: RequestRef) {
  const { credentials } = await ownedRequest(merchantId, ref);
  return connectionQR(credentials);
}

async function connectionQR(credentials: Credentials) {
  const data = await greenWorkspaceCall(credentials, 'qr');
  if (data.type === 'alreadyLogged') return { qrCodeUrl: null, alreadyConnected: true };
  if (data.type !== 'qrCode' || typeof data.message !== 'string' || data.message.length > 2_000_000 || !/^[A-Za-z0-9+/=\r\n]+$/.test(data.message)) throw failed();
  return { qrCodeUrl: data.message, alreadyConnected: false };
}

async function findOtherMerchantInstanceByPhone(phoneDigits: string, merchantId: number, excludeInstanceId?: number): Promise<{ id: number; merchantId: number } | null> {
  try {
    const { getPool } = await import('../db');
    const pool = await getPool();
    if (!pool) return null;
    const [rows] = await pool.execute(
      `SELECT id, merchant_id AS merchantId, phone_number AS phoneNumber
         FROM whatsapp_instances
        WHERE merchant_id <> ?
          AND status IN ('active', 'inactive', 'pending')
          AND phone_number IS NOT NULL
          AND phone_number <> ''`,
      [merchantId],
    );
    if (!Array.isArray(rows)) return null;
    for (const row of rows as any[]) {
      if (excludeInstanceId && Number(row.id) === excludeInstanceId) continue;
      try {
        if (canonicalWhatsAppPhoneDigits(String(row.phoneNumber)) === phoneDigits) {
          return { id: Number(row.id), merchantId: Number(row.merchantId) };
        }
      } catch {
        // Ignore unparseable legacy rows
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function verifyConnection(merchantId: number, credentials: Credentials, existing: Awaited<ReturnType<typeof getWhatsAppInstanceById>>, forceWebhook: boolean, activate = true) {
  const state = await greenWorkspaceCall(credentials, 'getStateInstance');
  if (state.stateInstance !== 'authorized') return { connected: false, status: 'waiting' as const };
  const settings = await greenWorkspaceCall(credentials, 'getSettings');
  const phone = typeof settings.wid === 'string' && /^\d{7,15}@c\.us$/.test(settings.wid) ? settings.wid.replace('@c.us', '') : null;
  if (!phone) throw failed(); // Never fall back to the unverified number typed in the request.
  const usage = await workspaceUsage(merchantId);
  if (activate && (!usage.known || usage.max === null || (existing ? usage.total > usage.max || usage.max === 0 : usage.total >= usage.max))) throw new TRPCError({ code: 'FORBIDDEN', message: 'Subscription limit prevents this connection' });
  const owner = await getActiveInstanceByPhoneNumber(phone);
  const crossTenantOwner = (!owner || owner.id === existing?.id)
    ? await findOtherMerchantInstanceByPhone(phone, merchantId, existing?.id)
    : null;
  if ((owner && owner.id !== existing?.id) || crossTenantOwner) {
    // Sever the victim's linked WhatsApp session from this instance immediately on conflict
    await greenWorkspaceCall(credentials, 'logout').catch(() => undefined);
    throw new TRPCError({ code: 'CONFLICT', message: 'Phone ownership conflict' });
  }
  if (existing?.status !== 'active' || existing.phoneNumber !== phone || forceWebhook) {
    const webhookUrl = `${process.env.VITE_APP_URL || 'https://sary.live'}/api/webhooks/greenapi`;
    const derivedToken = deriveGreenWebhookToken(credentials.instanceId, credentials.token);
    const webhookTokenHash = hashGreenWebhookToken(derivedToken);
    const webhook = await greenWorkspaceCall(
      credentials,
      'setSettings',
      buildGreenApiWebhookSettings({
        webhookUrl,
        webhookUrlToken: `Bearer ${derivedToken}`,
      }),
    );
    if (webhook.saveSettings !== true) throw failed();
    const connectedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    if (existing) await updateWhatsAppInstance(existing.id, { status: activate ? 'active' : existing.status, phoneNumber: phone, connectedAt, webhookUrl, webhookTokenHash });
    else {
      const created = await createWhatsAppInstance({ merchantId, ...credentials, status: 'active', phoneNumber: phone, connectedAt, webhookUrl, webhookTokenHash, isPrimary: 0 });
      if (!created) throw failed();
    }
  }
  return { connected: true, status: 'authorized' as const, phoneNumber: phone };
}

export async function confirmWorkspaceRequest(merchantId: number, ref: RequestRef) {
  const { request, credentials, existing } = await ownedRequest(merchantId, ref);
  const result = await verifyConnection(merchantId, credentials, existing, request.status === 'approved');
  if (!result.connected || !result.phoneNumber) return result;
  // A failed completion can be retried using the existing exact provider identity.
  if (ref.source === 'legacy') await updateWhatsAppConnectionRequest(request.id, { status: 'connected', connectedAt: new Date().toISOString().slice(0, 19).replace('T', ' ') });
  else await completeWhatsAppRequest(request.id, result.phoneNumber);
  return result;
}

async function ownedInstance(merchantId: number, instanceId: number) {
  const instance = await getWhatsAppInstanceById(instanceId);
  if (!instance || instance.merchantId !== merchantId) throw new TRPCError({ code: 'NOT_FOUND', message: 'Connection not found' });
  if (instance.provider !== 'green_api') throw new TRPCError({ code: 'BAD_REQUEST', message: 'QR is only available for Green API' });
  return instance;
}
export async function workspaceInstanceQR(merchantId: number, instanceId: number) {
  const result = await connectionQR(await ownedInstance(merchantId, instanceId));
  return { qrCode: result.qrCodeUrl, status: result.alreadyConnected ? 'already_connected' : 'waiting' };
}
export async function confirmWorkspaceInstance(merchantId: number, instanceId: number, forceWebhook = true, preserveStatus = false) {
  const instance = await ownedInstance(merchantId, instanceId);
  return verifyConnection(merchantId, instance, instance, forceWebhook, !preserveStatus);
}
export async function reconnectWorkspaceInstance(merchantId: number, instanceId: number) {
  const instance = await ownedInstance(merchantId, instanceId);
  const result = await greenWorkspaceCall(instance, 'logout');
  if (result.isLogout !== true) throw failed();
  // Preserve the last verified number and request history; canonical update elects a replacement primary.
  await updateWhatsAppInstance(instance.id, { status: 'inactive' });
  return { success: true as const };
}

async function enforceWorkspaceRateLimit(policy: {
  namespace: string;
  identity: string;
  maxRequests: number;
  windowMs: number;
}, message: string): Promise<void> {
  try {
    const decision = await reserveApiRateLimit(policy);
    if (!decision.allowed) {
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message });
    }
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (process.env.NODE_ENV === 'production') {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Rate limiter unavailable' });
    }
  }
}

/**
 * Waterfall self-service WhatsApp provisioning:
 * 1. Reuse existing open (approved/pending) request to avoid duplicate claims/billing.
 * 2. Green API Partner API if configured (`GREEN_API_PARTNER_TOKEN`).
 * 3. Pre-warmed `whatsapp_instance_pool` (with automatic Super Admin alert on low/empty).
 * 4. Standard manual `'pending'` request fallback + urgent Super Admin empty-pool alert.
 */
export async function autoProvisionWorkspaceWhatsApp(
  merchantId: number,
  opts?: { phoneNumber?: string; businessName?: string },
): Promise<{
  mode: 'existing_approved' | 'existing_pending' | 'partner' | 'pool' | 'manual_pending';
  requestId: number;
  source: RequestSource;
  readyForPairing: boolean;
}> {
  const dbMod = await import('../db');
  const pool = typeof dbMod.getPool === 'function' ? await dbMod.getPool().catch(() => null) : null;
  const lockName = `sari:wa-provision:${merchantId}`;
  let lockConn: any = null;
  let locked = false;

  try {
    if (pool) {
      lockConn = await pool.getConnection();
      const [lockRows] = await lockConn.execute('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
      if (Number((lockRows as any[])?.[0]?.acquired) !== 1) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Provisioning already in progress for this store' });
      }
      locked = true;
    }

    const usage = await workspaceUsage(merchantId);
    if (!usage.known || usage.max === null || usage.remaining === null || usage.remaining <= 0) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Subscription limit prevents adding another WhatsApp number' });
    }

    const existingRequests = await listWorkspaceRequests(merchantId);
    const openApproved = existingRequests.find(r => r.status === 'approved');
    if (openApproved) {
      return {
        mode: 'existing_approved',
        requestId: openApproved.id,
        source: openApproved.source,
        readyForPairing: true,
      };
    }
    const openPending = existingRequests.find(r => r.status === 'pending');
    if (openPending) {
      return {
        mode: 'existing_pending',
        requestId: openPending.id,
        source: openPending.source,
        readyForPairing: false,
      };
    }

    await enforceWorkspaceRateLimit(
      {
        namespace: 'whatsapp:auto_provision',
        identity: String(merchantId),
        maxRequests: 3,
        windowMs: 24 * 60 * 60 * 1000,
      },
      'Daily WhatsApp provisioning limit reached. Please try again tomorrow.',
    );

    const webhookUrlBase = (process.env.VITE_APP_URL || 'https://sary.live').replace(/\/+$/, '');
    const webhookUrl = `${webhookUrlBase}/api/webhooks/greenapi`;
    const nowDb = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const phoneNumber = opts?.phoneNumber?.trim() || null;
    const businessName = opts?.businessName?.trim() || null;

    if (isGreenPartnerConfigured()) {
      let createdPartner: Awaited<ReturnType<typeof createPartnerInstance>> | null = null;
      try {
        createdPartner = await createPartnerInstance({ webhookUrl });
        const request = await dbMod.createWhatsAppRequest({
          merchantId,
          phoneNumber,
          businessName,
          status: 'approved',
          instanceId: createdPartner.instanceId,
          token: createdPartner.token,
          apiUrl: createdPartner.apiUrl,
          reviewedAt: nowDb,
        });
        if (!request) throw failed();
        return {
          mode: 'partner',
          requestId: request.id,
          source: 'current',
          readyForPairing: true,
        };
      } catch (partnerErr) {
        if (createdPartner?.instanceId) {
          await deletePartnerInstance(createdPartner.instanceId).catch(() => undefined);
        }
        console.warn('[WhatsAppProvision] Partner API failed, falling back to pool:', {
          merchantId,
          error: partnerErr instanceof Error ? partnerErr.message : 'unknown_error',
        });
      }
    }

    let poolExhausted = false;
    let claimedPool: Awaited<ReturnType<typeof claimPoolInstanceForMerchant>> | null = null;
    try {
      claimedPool = await claimPoolInstanceForMerchant({ merchantId, webhookUrlBase });
      if (claimedPool) {
        const request = await dbMod.createWhatsAppRequest({
          merchantId,
          phoneNumber,
          businessName,
          status: 'approved',
          instanceId: claimedPool.instanceId,
          token: claimedPool.token,
          apiUrl: claimedPool.apiUrl,
          reviewedAt: nowDb,
        });
        if (!request) throw failed();
        return {
          mode: 'pool',
          requestId: request.id,
          source: 'current',
          readyForPairing: true,
        };
      }
      poolExhausted = true;
    } catch (poolErr) {
      if (claimedPool?.poolId) {
        await releasePoolInstanceClaim(claimedPool.poolId, merchantId).catch(() => undefined);
      }
      console.warn('[WhatsAppProvision] Pool claim failed (transient error, not marking pool empty), falling back to manual review:', {
        merchantId,
        error: poolErr instanceof Error ? poolErr.message : 'unknown_error',
      });
    }

    if (poolExhausted) {
      void notifySuperAdminPoolAlert({ remaining: 0, merchantId, reason: 'empty' }).catch(() => {});
    }
    const pendingReq = await dbMod.createWhatsAppRequest({
      merchantId,
      phoneNumber,
      businessName,
      status: 'pending',
    });
    if (!pendingReq) throw failed();
    return {
      mode: 'manual_pending',
      requestId: pendingReq.id,
      source: 'current',
      readyForPairing: false,
    };
  } finally {
    if (lockConn) {
      let releaseOk = true;
      if (locked) {
        try {
          await lockConn.execute('SELECT RELEASE_LOCK(?)', [lockName]);
        } catch {
          releaseOk = false;
        }
      }
      if (releaseOk) {
        lockConn.release();
      } else if (typeof lockConn.destroy === 'function') {
        lockConn.destroy();
      } else {
        lockConn.release();
      }
    }
  }
}

/**
 * Request an 8-character WhatsApp Phone Pairing Code (`getAuthorizationCode`) so a
 * merchant can link WhatsApp from the same mobile phone without scanning a QR code.
 */
export async function requestWorkspacePairingCode(
  merchantId: number,
  target: RequestRef | { instanceId: number },
  phoneNumber: string,
): Promise<{ status: true; code: string; expiresInSeconds: number }> {
  let digits: string;
  try {
    digits = canonicalWhatsAppPhoneDigits(phoneNumber);
  } catch {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid WhatsApp phone number' });
  }

  // Anti-spam cross-tenant guard: reject numbers owned by another merchant (active OR paused/inactive)
  const owner = await getActiveInstanceByPhoneNumber(digits);
  const otherTenantOwner = (!owner || owner.merchantId === merchantId)
    ? await findOtherMerchantInstanceByPhone(digits, merchantId)
    : null;
  if ((owner && owner.merchantId !== merchantId) || otherTenantOwner) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Phone number is already connected to another account' });
  }

  await enforceWorkspaceRateLimit(
    {
      namespace: 'whatsapp:pairing_merchant',
      identity: String(merchantId),
      maxRequests: 5,
      windowMs: 60 * 60 * 1000,
    },
    'Too many pairing code requests for this store. Please try again later.',
  );
  await enforceWorkspaceRateLimit(
    {
      namespace: 'whatsapp:pairing_phone',
      identity: digits,
      maxRequests: 3,
      windowMs: 60 * 60 * 1000,
    },
    'Too many pairing code requests for this phone number. Please try again later.',
  );

  let credentials: Credentials;
  if ('instanceId' in target) {
    const inst = await ownedInstance(merchantId, target.instanceId);
    credentials = { instanceId: inst.instanceId, token: inst.token, apiUrl: inst.apiUrl };
  } else {
    const owned = await ownedRequest(merchantId, target);
    if (owned.request.status !== 'approved') {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Request is not approved for pairing' });
    }
    credentials = owned.credentials;
  }

  const state = await greenWorkspaceCall(credentials, 'getStateInstance');
  if (state.stateInstance === 'authorized') {
    throw new TRPCError({ code: 'CONFLICT', message: 'WhatsApp instance is already connected' });
  }

  const data = await greenWorkspaceCall(credentials, 'getAuthorizationCode', {
    phoneNumber: Number(digits),
  });
  const code = typeof data.code === 'string' ? data.code.trim() : '';
  if (data.status !== true || !code) {
    throw failed();
  }

  return {
    status: true,
    code,
    expiresInSeconds: 150,
  };
}
