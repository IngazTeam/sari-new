import { withAiBudget } from './budget-ledger';
import {readBoundedProviderBody} from './bounded-provider-body';
import { getOptionalZahyPiRequestContext } from './zahypi-client';
import { resolveZahyPiRuntimeConfig } from './zahypi-client';
import { getPool } from '../db/connection';
import { GoogleAuth } from 'google-auth-library';

export type VoiceTtsResult = {
  buffer: Buffer;
  contentType: 'audio/ogg';
  fileName: 'voice-reply.ogg';
};

export type SynthesizeSaudiVoiceOptions = {
  merchantId?: number;
  voiceId?: string;
  dialect?: string;
  provider?: 'auto' | 'hamsa' | 'elevenlabs' | 'gemini';
};

const TTS_TIMEOUT_MS = 8_000;
const MAX_TTS_TEXT_CHARS = 1_500;
const MAX_TTS_AUDIO_BYTES = 2 * 1024 * 1024;
const ALLOWED_DIALECTS = new Set(['ksa', 'gulf', 'egypt', 'shami', 'msa']);
const DEFAULT_ELEVENLABS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const SAFE_VOICE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const readBoundedAudioBuffer = (response:Response, label:string, limit=MAX_TTS_AUDIO_BYTES) => readBoundedProviderBody(response,label,limit);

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

const dialectPrompt: Record<string, string> = { ksa:'Saudi Arabic', gulf:'Gulf Arabic', egypt:'Egyptian Arabic', shami:'Levantine Arabic', msa:'Modern Standard Arabic' };

async function geminiSpeech(text: string, options: SynthesizeSaudiVoiceOptions): Promise<VoiceTtsResult | null> {
  const model = process.env.SARI_GEMINI_TTS_MODEL?.trim();
  const project = process.env.SARI_GEMINI_TTS_PROJECT?.trim();
  if (!model || !/^gemini-[a-zA-Z0-9.-]{1,88}-tts(?:-preview)?$/.test(model) || !project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)
    || !options.merchantId || !ALLOWED_DIALECTS.has(options.dialect ?? 'ksa')) return null;
  const route = await resolveZahyPiRuntimeConfig(undefined, { refresh:true });
  if (!route.enabled || route.provider !== 'openai') return null;
  const pool = await getPool();
  if (!pool) return null;
  // Cloud TTS returns encoded audio without token usage. Require an approved flat rate for this bounded call.
  const [cards] = await pool.execute<any[]>("SELECT 1 FROM ai_price_cards WHERE enabled=1 AND provider='gemini' AND model=? AND flat_micro_usd>0 AND input_micro_usd_per_million=0 AND output_micro_usd_per_million=0", [model]);
  if (!cards.length) return null;
  const buffer = await withAiBudget({ merchantId: options.merchantId, provider:'gemini', model, taskType:'voice.tts',
    inputTokens: Buffer.byteLength(text), maxOutputTokens:0 }, async () => {
    const token = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getAccessToken();
    if (!token) throw Error('Cloud speech authorization unavailable');
    const result = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize', { method:'POST', redirect:'error',
      signal:AbortSignal.timeout(TTS_TIMEOUT_MS), headers:{ Authorization:'Bearer '+token,'x-goog-user-project':project,'Content-Type':'application/json' },
      body:JSON.stringify({ input:{ text, prompt:'Read the supplied text verbatim in '+dialectPrompt[options.dialect ?? 'ksa']+'.' },
        voice:{ languageCode:options.dialect === 'egypt' ? 'ar-EG' : 'ar-001', name:options.voiceId && SAFE_VOICE_ID_PATTERN.test(options.voiceId) ? options.voiceId : 'Kore', modelName:model },
        audioConfig:{ audioEncoding:'OGG_OPUS' } }) });
    if (!result.ok) { await result.body?.cancel(); throw Error('Cloud speech unavailable'); }
    const raw = await readBoundedAudioBuffer(result, 'Gemini', Math.ceil(MAX_TTS_AUDIO_BYTES * 4 / 3) + 512);
    const encoded = JSON.parse(raw.toString('utf8')).audioContent;
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(encoded)) throw Error('Invalid speech response');
    const audio = Buffer.from(encoded, 'base64');
    if (audio.length > MAX_TTS_AUDIO_BYTES || audio.toString('ascii',0,4) !== 'OggS' || !audio.subarray(0,256).includes(Buffer.from('OpusHead'))) throw Error('Invalid speech encoding');
    return audio;
  }, () => ({ prompt_tokens:Buffer.byteLength(text),completion_tokens:0 }));
  return {buffer,contentType:'audio/ogg',fileName:'voice-reply.ogg'};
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
  if (options?.provider === 'gemini') {
    if (text.trim().length > MAX_TTS_TEXT_CHARS) return null;
    try { return await geminiSpeech(cleanText, options); } catch { return null; }
  }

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
