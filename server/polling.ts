/** Green API polling transport. Business logic lives in the durable inbound worker. */
import * as whatsapp from './whatsapp';
import { getAllWhatsAppConnectionRequests, getPool, getWhatsAppConnectionRequestByMerchantId } from './db';
import { decryptSecret } from './security/secrets';
import { resolveGreenApiBaseUrl } from './whatsapp/green-api-safety';

const activePollers = new Map<number, NodeJS.Timeout>();
const pollingMerchantsInFlight = new Set<number>();
const POLLING_INTERVAL = 2000;
const DEFAULT_MAX_GREEN_POLLERS = 20;
const POLLING_START_BATCH_SIZE = 5;

type PollerCandidate = {
  merchantId: number;
  instanceId: string;
  apiToken: string;
  apiUrl?: string | null;
};

function readMaxGreenPollers(): number {
  const parsed = Number(process.env.SARI_MAX_GREEN_POLLERS || DEFAULT_MAX_GREEN_POLLERS);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_GREEN_POLLERS;
}

async function startPollingWithCredentials(candidate: PollerCandidate): Promise<{ success: boolean; error?: string }> {
  const { merchantId, instanceId, apiToken } = candidate;
  if (activePollers.has(merchantId)) {
    console.log(`[Polling] Already polling for merchant ${merchantId}`);
    return { success: true };
  }

  const apiUrl = resolveGreenApiBaseUrl(candidate.apiUrl);

  // A settings read failure is not evidence that the instance uses polling.
  // Never clear a webhook here: a concurrent settings change may have enabled it.
  const currentSettings = await whatsapp.getWebhookSettings(instanceId, apiToken, apiUrl);
  if (currentSettings.error || typeof currentSettings.webhookUrl !== 'string') {
    return { success: false, error: 'Unable to verify WhatsApp delivery mode' };
  }
  if (currentSettings.webhookUrl.trim()) {
    console.log(`[Polling] Skipping merchant ${merchantId}: webhook delivery is configured`);
    return { success: true };
  }
  console.log(`[Polling] Starting polling for merchant ${merchantId} (no webhook configured)`);

  const interval = setInterval(async () => {
    await pollMessages(merchantId, instanceId, apiToken, apiUrl);
  }, POLLING_INTERVAL);

  activePollers.set(merchantId, interval);

  // Poll immediately
  await pollMessages(merchantId, instanceId, apiToken, apiUrl);

  return { success: true };
}

/**
 * Start polling for a specific merchant
 */
export async function startPolling(merchantId: number): Promise<{ success: boolean; error?: string }> {
  try {
    if (activePollers.has(merchantId)) {
      console.log(`[Polling] Already polling for merchant ${merchantId}`);
      return { success: true };
    }

    const connection = await getWhatsAppConnectionRequestByMerchantId(merchantId);
    if (connection && connection.status === 'connected') {
      if (!connection.instanceId || !connection.apiToken) {
        return { success: false, error: 'Missing Green API credentials' };
      }
      return await startPollingWithCredentials({
        merchantId,
        instanceId: connection.instanceId,
        apiToken: connection.apiToken,
        apiUrl: connection.apiUrl,
      });
    }

    const dbMod = await import('./db');
    const primary = typeof dbMod.getPrimaryWhatsAppInstance === 'function'
      ? await dbMod.getPrimaryWhatsAppInstance(merchantId)
      : undefined;
    if (primary && primary.status === 'active' && (primary.provider || 'green_api') === 'green_api' && primary.instanceId && primary.token) {
      return await startPollingWithCredentials({
        merchantId,
        instanceId: primary.instanceId,
        apiToken: primary.token,
        apiUrl: primary.apiUrl,
      });
    }

    return { success: false, error: 'WhatsApp not connected' };
  } catch (error: any) {
    console.error(`[Polling] Error starting polling for merchant ${merchantId}:`, error);
    return { success: false, error: error.message };
  }
}

/**
 * Stop polling for a specific merchant
 */
export function stopPolling(merchantId: number): void {
  const interval = activePollers.get(merchantId);
  if (interval) {
    clearInterval(interval);
    activePollers.delete(merchantId);
    console.log(`[Polling] Stopped polling for merchant ${merchantId}`);
  }
}

/**
 * Poll for messages from Green API
 */
async function pollMessages(
  merchantId: number,
  instanceId: string,
  apiToken: string,
  apiUrl: string
): Promise<void> {
  if (pollingMerchantsInFlight.has(merchantId)) return;
  pollingMerchantsInFlight.add(merchantId);

  try {
    // Receive notification from Green API
    const { notification, receiptId, error } = await whatsapp.receiveNotification(instanceId, apiToken, apiUrl);

    if (error) {
      console.error(`[Polling] Error receiving notification for merchant ${merchantId}:`, error);
      return;
    }

    if (!notification || !receiptId) {
      // No new messages
      return;
    }

    console.log(`[Polling] Received notification for merchant ${merchantId}`, {
      typeWebhook: notification.typeWebhook || 'unknown',
      hasMessageData: Boolean(notification.messageData),
    });

    // Process the notification
    const { acceptWhatsAppEvent } = await import('./messaging/ingress');
    const accepted = await acceptWhatsAppEvent({
      ...notification,
      instanceData: { ...notification.instanceData, idInstance: instanceId },
    }, 'polling', merchantId);
    if (!accepted.success) throw new Error('Polling event was not accepted');

    // Delete the notification from queue
    const deleteResult = await whatsapp.deleteNotification(instanceId, apiToken, receiptId, apiUrl);
    if (!deleteResult.success) {
      console.warn(`[Polling] Notification ${receiptId} was processed but not acknowledged: ${deleteResult.error || 'unknown error'}`);
    }
  } catch (error) {
    console.error(`[Polling] Error polling messages for merchant ${merchantId}:`, error);
  } finally {
    pollingMerchantsInFlight.delete(merchantId);
  }
}

/**
 * Start polling for connected merchants (capped & batched)
 */
export async function startAllPolling(): Promise<void> {
  try {
    console.log('[Polling] Starting polling for connected Green API instances...');
    const maxPollers = readMaxGreenPollers();
    const candidatesByMerchant = new Map<number, PollerCandidate>();

    try {
      const pool = typeof getPool === 'function' ? await getPool() : null;
      if (pool) {
        const [rows] = await pool.execute(
          `SELECT merchant_id AS merchantId, instance_id AS instanceId, token, api_url AS apiUrl
             FROM whatsapp_instances
            WHERE provider = 'green_api'
              AND status = 'active'
              AND instance_id <> ''
              AND token <> ''
            ORDER BY is_primary DESC, id ASC
            LIMIT ?`,
          [maxPollers * 2],
        );
        if (Array.isArray(rows)) {
          for (const row of rows as any[]) {
            const merchantId = Number(row.merchantId);
            if (!Number.isSafeInteger(merchantId) || merchantId <= 0 || candidatesByMerchant.has(merchantId)) continue;
            const decryptedToken = decryptSecret(String(row.token || ''));
            if (!row.instanceId || !decryptedToken) continue;
            candidatesByMerchant.set(merchantId, {
              merchantId,
              instanceId: String(row.instanceId),
              apiToken: decryptedToken,
              apiUrl: row.apiUrl,
            });
            if (candidatesByMerchant.size >= maxPollers) break;
          }
        }
      }
    } catch (poolErr) {
      console.warn('[Polling] Failed to query whatsapp_instances; falling back to connection requests:', poolErr);
    }

    if (candidatesByMerchant.size === 0) {
      const connections = await getAllWhatsAppConnectionRequests();
      for (const connection of connections || []) {
        if (
          connection.status === 'connected'
          && connection.instanceId
          && connection.apiToken
          && !candidatesByMerchant.has(connection.merchantId)
        ) {
          candidatesByMerchant.set(connection.merchantId, {
            merchantId: connection.merchantId,
            instanceId: connection.instanceId,
            apiToken: connection.apiToken,
            apiUrl: connection.apiUrl,
          });
          if (candidatesByMerchant.size >= maxPollers) break;
        }
      }
    }

    const candidates = Array.from(candidatesByMerchant.values()).slice(0, maxPollers);
    for (let i = 0; i < candidates.length; i += POLLING_START_BATCH_SIZE) {
      if (activePollers.size >= maxPollers) break;
      const batch = candidates.slice(i, i + POLLING_START_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(candidate => startPollingWithCredentials(candidate)),
      );
    }

    console.log(`[Polling] Polling initialization complete (candidates: ${candidates.length}, active: ${activePollers.size}, cap: ${maxPollers})`);
  } catch (error) {
    console.error('[Polling] Error starting all polling:', error);
  }
}

/**
 * Stop all polling
 */
export function stopAllPolling(): void {
  console.log('[Polling] Stopping all polling...');
  activePollers.forEach((interval, merchantId) => {
    clearInterval(interval);
    console.log(`[Polling] Stopped polling for merchant ${merchantId}`);
  });
  activePollers.clear();
}

/**
 * Get polling status
 */
export function getPollingStatus(): { merchantId: number; active: boolean }[] {
  return Array.from(activePollers.keys()).map(merchantId => ({
    merchantId,
    active: true,
  }));
}

/**
 * Restart polling for a specific merchant
 * This will stop the current polling, clear webhook URL, and start fresh
 */
export async function restartPolling(merchantId: number): Promise<{ success: boolean; error?: string }> {
  try {
    console.log(`[Polling] Restarting polling for merchant ${merchantId}...`);
    stopPolling(merchantId);
    await new Promise(resolve => setTimeout(resolve, 1000));
    return await startPolling(merchantId);
  } catch (error: any) {
    console.error(`[Polling] Error restarting polling for merchant ${merchantId}:`, error);
    return { success: false, error: error.message };
  }
}

/**
 * Restart all polling
 * This will stop all current polling, clear webhook URLs, and start fresh
 */
export async function restartAllPolling(): Promise<void> {
  try {
    console.log('[Polling] Restarting all polling...');
    stopAllPolling();
    await new Promise(resolve => setTimeout(resolve, 2000));
    await startAllPolling();
  } catch (error) {
    console.error('[Polling] Error restarting all polling:', error);
  }
}

/**
 * Force clear webhook and restart polling for a merchant
 * Use this when webhook is blocking polling
 */
export async function forceClearAndRestartPolling(merchantId: number): Promise<{ success: boolean; error?: string }> {
  try {
    console.log(`[Polling] Force clearing webhook and restarting polling for merchant ${merchantId}...`);

    const connection = await getWhatsAppConnectionRequestByMerchantId(merchantId);
    if (!connection || connection.status !== 'connected') {
      return { success: false, error: 'WhatsApp not connected' };
    }

    if (!connection.instanceId || !connection.apiToken) {
      return { success: false, error: 'Missing Green API credentials' };
    }

    stopPolling(merchantId);

    const apiUrl = resolveGreenApiBaseUrl(connection.apiUrl);
    console.log(`[Polling] Force clearing webhook URL for instance ${connection.instanceId}...`);

    const clearResult = await whatsapp.clearWebhookUrl(connection.instanceId, connection.apiToken, apiUrl);

    if (clearResult.success) {
      console.log('[Polling] Webhook URL cleared successfully. Waiting for Green API to process...');
      await new Promise(resolve => setTimeout(resolve, 60000));
    } else {
      console.warn(`[Polling] Warning: Failed to clear webhook URL: ${clearResult.error}`);
    }

    return await startPolling(merchantId);
  } catch (error: any) {
    console.error(`[Polling] Error in forceClearAndRestartPolling for merchant ${merchantId}:`, error);
    return { success: false, error: error.message };
  }
}
