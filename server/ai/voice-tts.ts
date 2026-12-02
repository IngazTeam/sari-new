import { withAiBudget } from './budget-ledger';
import { getOptionalZahyPiRequestContext } from './zahypi-client';

export type VoiceTtsResult = {
  buffer: Buffer;
  contentType: 'audio/ogg';
  fileName: 'voice-reply.ogg';
};

export type SynthesizeSaudiVoiceOptions = {
  merchantId?: number;
  voiceId?: string;
  dialect?: string;
  provider?: 'auto' | 'hamsa' | 'elevenlabs';
};

const TTS_TIMEOUT_MS = 8_000;
const MAX_TTS_TEXT_CHARS = 1_500;
const MAX_TTS_AUDIO_BYTES = 2 * 1024 * 1024;
const ALLOWED_DIALECTS = new Set(['ksa', 'gulf', 'egypt', 'shami', 'msa']);
const DEFAULT_ELEVENLABS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const SAFE_VOICE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

async function readBoundedAudioBuffer(response: Response, providerLabel: string): Promise<Buffer> {
  const declared = Number(response.headers?.get?.('content-length') || '0');
  if (Number.isFinite(declared) && declared > MAX_TTS_AUDIO_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`${providerLabel} TTS audio exceeds size cap`);
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_TTS_AUDIO_BYTES) {
          void reader.cancel().catch(() => undefined);
          throw new Error(`${providerLabel} TTS audio exceeds size cap`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > MAX_TTS_AUDIO_BYTES) {
    throw new Error(`${providerLabel} TTS audio exceeds size cap`);
  }
  return Buffer.from(arrayBuffer);
}

async function callHamsaTts(
  apiKey: string,
  text: string,
  options?: SynthesizeSaudiVoiceOptions,
): Promise<Buffer> {
  const voiceId = options?.voiceId?.trim();
  const rawDialect = options?.dialect?.trim().toLowerCase() || 'ksa';
  const dialect = ALLOWED_DIALECTS.has(rawDialect) ? rawDialect : 'ksa';
  const body: Record<string, unknown> = {
    model: 'hamsa-tts-omni-v2.8',
    text,
    dialect,
    ...(voiceId && SAFE_VOICE_ID_PATTERN.test(voiceId) ? { voiceId } : {}),
  };

  const response = await fetch('https://api.tryhamsa.com/v1/realtime/tts', {
    method: 'POST',
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'audio/ogg, audio/opus, audio/mpeg, application/octet-stream',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
    redirect: 'error',
  });

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Hamsa TTS status ${response.status}`);
  }

  const buffer = await readBoundedAudioBuffer(response, 'Hamsa');
  if (!buffer.length) {
    throw new Error('Empty Hamsa TTS audio');
  }
  return buffer;
}

async function callElevenLabsTts(
  apiKey: string,
  text: string,
  options?: SynthesizeSaudiVoiceOptions,
): Promise<Buffer> {
  const candidateVoiceId = options?.voiceId?.trim() || process.env.ELEVENLABS_VOICE_ID?.trim() || DEFAULT_ELEVENLABS_VOICE_ID;
  const voiceId = SAFE_VOICE_ID_PATTERN.test(candidateVoiceId) ? candidateVoiceId : DEFAULT_ELEVENLABS_VOICE_ID;

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=opus_48000_64`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/ogg, audio/opus, application/octet-stream',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_multilingual_v2',
      }),
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      redirect: 'error',
    },
  );

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`ElevenLabs TTS status ${response.status}`);
  }

  const buffer = await readBoundedAudioBuffer(response, 'ElevenLabs');
  if (!buffer.length) {
    throw new Error('Empty ElevenLabs TTS audio');
  }
  return buffer;
}

/**
 * Synthesizes a Saudi Arabic voice reply (OGG/Opus) using Hamsa or ElevenLabs
 * under platform AI budget governance and an 8s timeout.
 * Always fails gracefully to `null` (text fallback) when unconfigured, over budget, or timed out.
 */
export async function synthesizeSaudiVoiceReply(
  text: string,
  options?: SynthesizeSaudiVoiceOptions,
): Promise<VoiceTtsResult | null> {
  const cleanText = text?.trim().slice(0, MAX_TTS_TEXT_CHARS);
  if (!cleanText) return null;

  const hamsaKey = process.env.HAMSA_API_KEY?.trim();
  const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();

  const requested = options?.provider || 'auto';
  const selected: 'hamsa' | 'elevenlabs' | null =
    requested === 'hamsa'
      ? (hamsaKey ? 'hamsa' : null)
      : requested === 'elevenlabs'
        ? (elevenKey ? 'elevenlabs' : null)
        : hamsaKey
          ? 'hamsa'
          : elevenKey
            ? 'elevenlabs'
            : null;

  if (!selected) return null;

  const merchantId = options?.merchantId ?? getOptionalZahyPiRequestContext()?.merchantId;
  const model = selected === 'hamsa' ? 'hamsa-tts-omni-v2.8' : 'eleven_multilingual_v2';
  const inputTokens = Buffer.byteLength(cleanText, 'utf8');

  try {
    const buffer = await withAiBudget(
      {
        merchantId,
        provider: selected,
        model,
        taskType: 'voice.tts',
        inputTokens,
        maxOutputTokens: 0,
      },
      async () =>
        selected === 'hamsa'
          ? callHamsaTts(hamsaKey!, cleanText, options)
          : callElevenLabsTts(elevenKey!, cleanText, options),
      () => ({ prompt_tokens: inputTokens, completion_tokens: 0 }),
    );

    if (!buffer || !buffer.length) return null;
    return {
      buffer,
      contentType: 'audio/ogg',
      fileName: 'voice-reply.ogg',
    };
  } catch {
    // Graceful text fallback: never throw or leak credentials/keys.
    console.warn(`[VoiceTTS] Falling back to text reply (provider=${selected})`);
    return null;
  }
}
