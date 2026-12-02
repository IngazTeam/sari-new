import { importConversationHistory } from '../conversation-import';
import { greenHistoryCall } from '../whatsapp/tenant-workspace';
import { normalizeHistoryChats, normalizeHistoryMessages } from '../whatsapp/history-normalization';

/** @deprecated Use importConversationHistory(merchantId) instead. */
export async function fetchGreenAPIChats(
  instanceId: string,
  token: string,
  apiUrl = 'https://api.green-api.com',
) {
  const raw = await greenHistoryCall({ instanceId, token, apiUrl });
  return normalizeHistoryChats(raw).chats;
}

/** @deprecated Use importConversationHistory(merchantId) instead. */
export async function fetchGreenAPIMessages(
  instanceId: string,
  token: string,
  chatId: string,
  limit: number = 100,
  apiUrl = 'https://api.green-api.com',
) {
  const raw = await greenHistoryCall({ instanceId, token, apiUrl }, chatId);
  return normalizeHistoryMessages(raw, chatId).messages.slice(0, limit);
}

/**
 * Unified Green API history sync delegating to the hardened
 * `importConversationHistory(merchantId)` pipeline.
 */
export async function syncGreenAPIData(
  merchantId: string | number,
  _instanceId?: string,
  _token?: string,
  _options: {
    syncChats?: boolean;
    syncMessages?: boolean;
    limit?: number;
  } = {},
) {
  const numericMerchantId = Number(merchantId);
  if (!Number.isSafeInteger(numericMerchantId) || numericMerchantId <= 0) {
    throw new Error('Invalid merchantId for Green API sync');
  }

  const startedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const imported = await importConversationHistory(numericMerchantId);

  return {
    merchantId: String(numericMerchantId),
    startedAt,
    status: 'completed' as const,
    chatsProcessed: imported.chatsImported,
    messagesProcessed: imported.messagesImported,
    errors: imported.errors ?? [],
    completedAt: new Date(),
  };
}

export async function getSyncStatus(merchantId: string) {
  return {
    merchantId,
    lastSync: new Date(),
    status: 'idle',
  };
}
