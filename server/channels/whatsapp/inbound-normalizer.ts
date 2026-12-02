import type { WhatsAppProviderKind } from './types';

export type NormalizedInboundKind =
  | 'text'
  | 'image'
  | 'voice'
  | 'audio'
  | 'video'
  | 'document'
  | 'interactive'
  | 'unknown';

export type NormalizedInboundEvent = {
  provider: WhatsAppProviderKind;
  accountId: string;
  messageId: string;
  chatId: string;
  senderId: string;
  senderPN: string | null;
  senderName: string | null;
  isGroup: boolean;
  isLid: boolean;
  timestamp: number;
  kind: NormalizedInboundKind;
  text: string | null;
  quotedStanzaId: string | null;
  quotedText: string | null;
  mediaUrl: string | null;
  mimeType: string | null;
  fileName: string | null;
  caption: string | null;
  mentionedJids: string[];
};

function cleanString(value: unknown, maxLen = 4096): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function extractGreenQuotedText(quoted: any): string | null {
  if (!quoted || typeof quoted !== 'object') return null;
  return (
    cleanString(quoted.textMessage)
    || cleanString(quoted.extendedTextMessage?.text)
    || cleanString(quoted.conversation)
    || cleanString(quoted.caption)
  );
}

function mapGreenKind(typeMessage: string | undefined): NormalizedInboundKind {
  switch (typeMessage) {
    case 'textMessage':
    case 'extendedTextMessage':
    case 'quotedMessage':
      return 'text';
    case 'imageMessage':
      return 'image';
    case 'voiceMessage':
      return 'voice';
    case 'audioMessage':
      return 'audio';
    case 'videoMessage':
      return 'video';
    case 'documentMessage':
      return 'document';
    case 'buttonsResponseMessage':
    case 'templateButtonsReplyMessage':
    case 'listResponseMessage':
    case 'interactiveButtonsResponse':
      return 'interactive';
    default:
      return 'unknown';
  }
}

function sanitizeHttpsInboundUrl(raw: unknown): string | null {
  const str = cleanString(raw, 2048);
  if (!str) return null;
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    const allowed = [
      'green-api.com',
      'greenapi.com',
      'digitaloceanspaces.com',
      'whatsapp.net',
      'yandexcloud.net',
      'storage.googleapis.com',
      'wa.me',
    ];
    if (!allowed.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeGreenApiInboundEvent(payload: any): NormalizedInboundEvent {
  const md = payload?.messageData || {};
  const sd = payload?.senderData || {};
  const accountId = String(payload?.instanceData?.idInstance ?? '');
  const messageId = String(payload?.idMessage ?? '');
  const chatId = String(sd.chatId || sd.sender || '');
  const senderId = String(sd.sender || sd.chatId || '');
  const senderPN = cleanString(sd.senderPN, 128);
  const senderName = cleanString(sd.senderName || sd.chatName, 160);
  const isGroup = chatId.endsWith('@g.us');
  const isLid = chatId.endsWith('@lid') || senderId.endsWith('@lid');
  const timestamp = Number.isFinite(Number(payload?.timestamp))
    ? Number(payload.timestamp)
    : Math.floor(Date.now() / 1000);

  const kind = mapGreenKind(md.typeMessage);
  const ext = md.extendedTextMessageData || {};
  const file = md.fileMessageData || {};
  const quotedObj = md.quotedMessage || ext.quotedMessage || null;

  const quotedStanzaId =
    cleanString(ext.stanzaId, 160)
    || cleanString(md.quotedMessage?.stanzaId, 160)
    || cleanString(ext.quotedMessage?.stanzaId, 160);

  const quotedText = extractGreenQuotedText(quotedObj);
  const caption = cleanString(file.caption || md.caption, 2048);

  const interactiveText =
    cleanString(md.buttonsResponseMessage?.selectedButtonText)
    || cleanString(md.templateButtonsReplyMessage?.selectedDisplayText)
    || cleanString(md.listResponseMessage?.title)
    || cleanString(md.interactiveButtonsResponse?.selectedButtonText);

  const text =
    cleanString(md.textMessageData?.textMessage)
    || cleanString(ext.text)
    || interactiveText
    || caption;

  const mediaUrl = sanitizeHttpsInboundUrl(md.downloadUrl || file.downloadUrl);
  const mimeType = cleanString(file.mimeType, 128);
  const fileName = cleanString(file.fileName, 255);

  const mentionedRaw = Array.isArray(ext.mentionedJidList) ? ext.mentionedJidList : [];
  const mentionedJids = mentionedRaw
    .filter((jid: unknown): jid is string => typeof jid === 'string' && jid.trim().length > 0)
    .map((jid: string) => jid.trim());

  return {
    provider: 'green_api',
    accountId,
    messageId,
    chatId,
    senderId,
    senderPN,
    senderName,
    isGroup,
    isLid,
    timestamp,
    kind,
    text,
    quotedStanzaId,
    quotedText,
    mediaUrl,
    mimeType,
    fileName,
    caption,
    mentionedJids,
  };
}

export type MetaCloudNormalizerInput = {
  phoneNumberId?: string | null;
  message: any;
  contact?: any;
  mediaUrl?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
  caption?: string | null;
};

function mapMetaKind(type: string | undefined, mediaObj: any): NormalizedInboundKind {
  switch (type) {
    case 'text':
      return 'text';
    case 'image':
      return 'image';
    case 'audio':
      return mediaObj?.voice ? 'voice' : 'audio';
    case 'video':
      return 'video';
    case 'document':
      return 'document';
    case 'button':
    case 'interactive':
      return 'interactive';
    default:
      return 'unknown';
  }
}

export function normalizeMetaCloudInboundEvent(input: MetaCloudNormalizerInput): NormalizedInboundEvent {
  const msg = input?.message || {};
  const from = String(msg.from || '');
  const contactId = String(input?.contact?.wa_id || from);
  const groupId = cleanString(msg.group_id, 128);
  const chatId = groupId || contactId || from;
  const senderId = from || contactId;
  const isGroup = Boolean(groupId) || chatId.endsWith('@g.us');
  const isLid = chatId.endsWith('@lid') || senderId.endsWith('@lid');
  const senderPN = !isLid && !senderId.endsWith('@g.us') && /^\d{6,20}$/.test(senderId.replace(/\D/g, ''))
    ? senderId.replace(/\D/g, '')
    : null;
  const senderName = cleanString(input?.contact?.profile?.name, 160);
  const timestamp = Number.isFinite(Number(msg.timestamp))
    ? Number(msg.timestamp)
    : Math.floor(Date.now() / 1000);

  const mediaObj = msg?.[msg.type] || null;
  const kind = mapMetaKind(msg.type, mediaObj);
  const caption = cleanString(input?.caption ?? mediaObj?.caption, 2048);

  const text =
    cleanString(msg.text?.body)
    || cleanString(msg.button?.text)
    || cleanString(msg.interactive?.button_reply?.title)
    || cleanString(msg.interactive?.list_reply?.title)
    || caption;

  const quotedStanzaId = cleanString(msg.context?.id, 160);
  const mediaUrl = cleanString(input?.mediaUrl, 2048);
  const mimeType = cleanString(input?.mimeType ?? mediaObj?.mime_type, 128);
  const fileName = cleanString(input?.fileName ?? mediaObj?.filename, 255);
  const mentionedRaw = Array.isArray(msg.context?.mentions) ? msg.context.mentions : [];
  const mentionedJids = mentionedRaw
    .filter((jid: unknown): jid is string => typeof jid === 'string' && jid.trim().length > 0)
    .map((jid: string) => jid.trim());

  return {
    provider: 'meta_cloud',
    accountId: String(input?.phoneNumberId || ''),
    messageId: String(msg.id || ''),
    chatId,
    senderId,
    senderPN,
    senderName,
    isGroup,
    isLid,
    timestamp,
    kind,
    text,
    quotedStanzaId,
    quotedText: null,
    mediaUrl,
    mimeType,
    fileName,
    caption,
    mentionedJids,
  };
}
