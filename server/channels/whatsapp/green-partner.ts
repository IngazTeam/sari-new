import { buildGreenApiWebhookSettings, resolveGreenApiBaseUrl } from '../../whatsapp/green-api-safety';
import { deriveGreenWebhookToken } from './green-webhook-token';

export type PartnerCreatedInstance = {
  instanceId: string;
  token: string;
  apiUrl: string;
};

function resolveGreenPartnerUrl(): string | null {
  const raw = process.env.GREEN_API_PARTNER_URL?.trim() || 'https://api.green-api.com';
  try {
    const parsed = new URL(raw);
    const hostname = parsed.hostname.toLowerCase();
    const isAllowed = ['api.green-api.com', 'api.greenapi.com', 'partner.green-api.com'].some(
      host => hostname === host || hostname.endsWith(`.${host}`),
    );
    if (!isAllowed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isGreenPartnerConfigured(): boolean {
  const token = process.env.GREEN_API_PARTNER_TOKEN?.trim();
  if (!token) return false;
  return resolveGreenPartnerUrl() !== null;
}

function partnerConfig(): { partnerUrl: string; partnerToken: string } {
  const partnerToken = process.env.GREEN_API_PARTNER_TOKEN?.trim();
  const partnerUrl = resolveGreenPartnerUrl();
  if (!partnerToken || !partnerUrl) {
    throw new Error('Green API Partner API is not configured');
  }
  return { partnerUrl, partnerToken };
}

export async function createPartnerInstance(options: {
  webhookUrl: string;
  webhookUrlToken?: string;
}): Promise<PartnerCreatedInstance> {
  const { partnerUrl, partnerToken } = partnerConfig();
  const response = await fetch(
    `${partnerUrl}/partner/createInstance/${encodeURIComponent(partnerToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        webhookUrl: options.webhookUrl,
        ...(options.webhookUrlToken ? { webhookUrlToken: options.webhookUrlToken } : {}),
        delaySendMessagesMilliseconds: 500,
        incomingWebhook: 'yes',
        outgoingWebhook: 'yes',
        outgoingMessageWebhook: 'yes',
        outgoingAPIMessageWebhook: 'yes',
        stateWebhook: 'yes',
        statusInstanceWebhook: 'yes',
        markIncomingMessagesReaded: 'yes',
        markIncomingMessagesReadedOnReply: 'yes',
        keepOnlineStatus: 'yes',
      }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    },
  );

  if (!response.ok) {
    throw new Error(`Partner createInstance failed (HTTP ${response.status})`);
  }

  const data = (await response.json()) as Record<string, any> | null;
  const instanceId = String(data?.idInstance ?? '').trim();
  const token = String(data?.apiTokenInstance ?? '').trim();
  if (!/^\d{5,30}$/.test(instanceId) || !token) {
    throw new Error('Partner createInstance returned incomplete credentials');
  }

  const apiUrl = resolveGreenApiBaseUrl(
    typeof data?.apiUrl === 'string' ? data.apiUrl : typeof data?.typeInstanceUrl === 'string' ? data.typeInstanceUrl : undefined,
  );

  try {
    // Brief readiness poll before applying per-instance webhook token settings
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const stateRes = await fetch(
          `${apiUrl}/waInstance${encodeURIComponent(instanceId)}/getStateInstance/${encodeURIComponent(token)}`,
          { signal: AbortSignal.timeout(6_000), redirect: 'error' },
        );
        if (stateRes.ok) {
          const stateJson = (await stateRes.json()) as { stateInstance?: string } | null;
          if (stateJson?.stateInstance) break;
        }
      } catch {
        // Instance may still be warming up
      }
      if (attempt < 4) {
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    }

    const webhookUrlToken = options.webhookUrlToken || `Bearer ${deriveGreenWebhookToken(instanceId, token)}`;
    const settingsRes = await fetch(
      `${apiUrl}/waInstance${encodeURIComponent(instanceId)}/setSettings/${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildGreenApiWebhookSettings({
            webhookUrl: options.webhookUrl,
            webhookUrlToken,
          }),
        ),
        signal: AbortSignal.timeout(12_000),
        redirect: 'error',
      },
    );
    if (!settingsRes.ok) {
      throw new Error(`Partner setSettings failed (HTTP ${settingsRes.status})`);
    }
  } catch (setupErr) {
    // Roll back orphan partner instance immediately so billing does not leak
    await deletePartnerInstance(instanceId).catch(() => undefined);
    throw setupErr;
  }

  return { instanceId, token, apiUrl };
}

export async function deletePartnerInstance(instanceId: string): Promise<boolean> {
  if (!/^\d{5,30}$/.test(String(instanceId || ''))) {
    throw new Error('Invalid Green API instanceId');
  }
  const { partnerUrl, partnerToken } = partnerConfig();
  const response = await fetch(
    `${partnerUrl}/partner/deleteInstanceAccount/${encodeURIComponent(partnerToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idInstance: Number(instanceId) }),
      signal: AbortSignal.timeout(12_000),
      redirect: 'error',
    },
  );
  if (!response.ok) return false;
  const data = (await response.json().catch(() => null)) as { deleteInstanceAccount?: boolean } | null;
  return data?.deleteInstanceAccount === true;
}

export async function listPartnerInstances(): Promise<Array<Record<string, any>>> {
  const { partnerUrl, partnerToken } = partnerConfig();
  const response = await fetch(
    `${partnerUrl}/partner/getInstances/${encodeURIComponent(partnerToken)}`,
    {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    },
  );
  if (!response.ok) {
    throw new Error(`Partner getInstances failed (HTTP ${response.status})`);
  }
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

/**
 * Reclaim abandoned partner-provisioned requests that were never scanned within `maxAgeHours`
 * so orphan Green API instances do not accumulate billing.
 */
export async function cleanupExpiredPendingPartnerInstances(maxAgeHours = 3): Promise<{
  checked: number;
  deleted: number;
}> {
  const result = { checked: 0, deleted: 0 };
  if (!isGreenPartnerConfigured()) return result;

  const hours = Number.isFinite(maxAgeHours) && maxAgeHours >= 1 ? Math.floor(maxAgeHours) : 3;
  const { getPool } = await import('../../db');
  const pool = await getPool();
  if (!pool) return result;

  const [rows] = await pool.execute(
    `SELECT wr.id, wr.instance_id AS instanceId, wr.token, wr.api_url AS apiUrl
       FROM whatsapp_requests wr
       LEFT JOIN whatsapp_instances wi ON wi.instance_id = wr.instance_id
       LEFT JOIN whatsapp_instance_pool wip ON wip.instance_id = wr.instance_id
      WHERE wr.status = 'approved'
        AND wr.instance_id IS NOT NULL
        AND wr.instance_id <> ''
        AND wr.reviewed_at IS NOT NULL
        AND wr.reviewed_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)
        AND wi.id IS NULL
        AND wip.id IS NULL
      LIMIT 50`,
    [hours],
  );
  const candidates = Array.isArray(rows) ? (rows as any[]) : [];
  if (!candidates.length) return result;

  // Fail closed if partner inventory cannot be verified so pool/manual requests are never misclassified
  let partnerInstances: Array<Record<string, any>>;
  try {
    partnerInstances = await listPartnerInstances();
  } catch (listErr) {
    console.warn('[GreenPartner] Cleanup skipped — listPartnerInstances unavailable:', {
      error: listErr instanceof Error ? listErr.message : 'unknown_error',
    });
    return result;
  }
  const partnerIds = new Set(partnerInstances.map(i => String(i?.idInstance ?? '')));
  if (partnerIds.size === 0) return result;

  for (const row of candidates) {
    const instanceId = String(row.instanceId || '');
    if (!instanceId || !partnerIds.has(instanceId)) continue;
    result.checked += 1;

    try {
      const apiUrl = resolveGreenApiBaseUrl(row.apiUrl);
      const { decryptSecret } = await import('../../security/secrets');
      const token = decryptSecret(String(row.token || ''));
      if (!token) continue;
      const stateRes = await fetch(
        `${apiUrl}/waInstance${encodeURIComponent(instanceId)}/getStateInstance/${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(6_000), redirect: 'error' },
      ).catch(() => null);
      const stateData = stateRes?.ok ? ((await stateRes.json().catch(() => null)) as { stateInstance?: string } | null) : null;
      // Only delete when provider explicitly confirms notAuthorized — never on transient timeouts/5xx
      if (stateData?.stateInstance !== 'notAuthorized') continue;

      const deleted = await deletePartnerInstance(instanceId);
      if (deleted) {
        result.deleted += 1;
        await pool.execute(
          `UPDATE whatsapp_requests
              SET status = 'rejected',
                  rejection_reason = 'partner_instance_expired',
                  updated_at = UTC_TIMESTAMP()
            WHERE id = ? AND status = 'approved'`,
          [row.id],
        );
      }
    } catch {
      // Non-blocking cleanup per row
    }
  }

  return result;
}
