import { downloadPublicMedia } from '../security/download-media';
import { storagePut } from '../storage';
import { getPool } from '../db';

export type ArchiveMediaKind = 'image' | 'voice' | 'audio' | 'document' | 'video';

function spacesOrigin(): string | null {
  const bucket = process.env.S3_BUCKET?.trim();
  const publicUrl = process.env.S3_PUBLIC_URL?.trim();
  if (!bucket || !publicUrl) return null;
  try {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function sanitizeArchiveFileName(fileName: string | undefined, kind: ArchiveMediaKind, mimeType?: string): string {
  const fallbackExt = kind === 'image' ? 'jpg'
    : (kind === 'voice' || kind === 'audio') ? 'ogg'
    : kind === 'video' ? 'mp4'
    : mimeType?.includes('pdf') ? 'pdf' : 'bin';
  const raw = String(fileName || `${kind}.${fallbackExt}`).trim();
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+/, '').slice(0, 100);
  return cleaned || `${kind}.${fallbackExt}`;
}

/**
 * Best-effort async archive of inbound WhatsApp media into DigitalOcean Spaces
 * (`merchants/${merchantId}/whatsapp-media/...`). Never blocks the caller or
 * threatens the inbound worker's 90s lease.
 */
export function scheduleGreenMediaArchiveToSpaces(params: {
  merchantId: number;
  messageId?: number | null;
  mediaUrl?: string | null;
  kind: ArchiveMediaKind;
  mimeType?: string;
  fileName?: string;
}): void {
  const { merchantId, messageId, mediaUrl, kind, mimeType, fileName } = params;
  if (!Number.isSafeInteger(merchantId) || merchantId <= 0) return;
  if (!Number.isSafeInteger(messageId) || !messageId || messageId <= 0) return;
  if (!mediaUrl || typeof mediaUrl !== 'string') return;

  const expectedOrigin = spacesOrigin();
  if (!expectedOrigin) return;

  try {
    const parsed = new URL(mediaUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.origin === expectedOrigin) return;
  } catch {
    return;
  }

  void (async () => {
    try {
      const { data, mimeType: detectedMime } = await downloadPublicMedia(mediaUrl.trim(), 16 * 1024 * 1024);
      const effectiveMime = String(mimeType || detectedMime || 'application/octet-stream').split(';')[0].trim();
      const safeName = sanitizeArchiveFileName(fileName, kind, effectiveMime);
      const key = `merchants/${merchantId}/whatsapp-media/${kind}/${messageId}-${safeName}`;
      const stored = await storagePut(key, data, effectiveMime || 'application/octet-stream', {
        acl: 'public-read',
      });
      if (!stored?.url) return;

      const pool = await getPool();
      if (!pool) return;

      if (kind === 'image') {
        await pool.execute(
          `UPDATE messages m
             INNER JOIN conversations c ON c.id = m.conversationId
             SET m.imageUrl = ?, m.mediaUrl = ?
           WHERE m.id = ? AND c.merchantId = ?`,
          [stored.url, stored.url, messageId, merchantId],
        );
      } else if (kind === 'voice' || kind === 'audio') {
        await pool.execute(
          `UPDATE messages m
             INNER JOIN conversations c ON c.id = m.conversationId
             SET m.voiceUrl = ?, m.mediaUrl = ?
           WHERE m.id = ? AND c.merchantId = ?`,
          [stored.url, stored.url, messageId, merchantId],
        );
      } else {
        await pool.execute(
          `UPDATE messages m
             INNER JOIN conversations c ON c.id = m.conversationId
             SET m.mediaUrl = ?
           WHERE m.id = ? AND c.merchantId = ?`,
          [stored.url, messageId, merchantId],
        );
      }
    } catch (err) {
      console.warn('[MediaArchive] Best-effort Spaces archive skipped:', {
        merchantId,
        messageId,
        kind,
        error: err instanceof Error ? err.message : 'unknown_error',
      });
    }
  })();
}
