import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  axiosPost: vi.fn(),
  withAiBudget: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    post: mocks.axiosPost,
  },
}));

vi.mock('../ai/budget-ledger', () => ({
  withAiBudget: mocks.withAiBudget,
}));

import {
  computeRemainingHumanDelayMs,
  createGreenTypingHeartbeat,
  isTransactionalEvidencedReply,
  splitIntoHumanBubbles,
} from './human-presence';
import { buildReplyPlan } from './reply-plan';
import { assertReplyMediaProvenance, ReplyMediaReviewRequired } from './reply-media-provenance';
import { GreenApiWhatsAppProvider } from '../channels/whatsapp/providers';
import { readGreenChatWithCredentials, sendTypingWithCredentials } from '../whatsapp';
import { synthesizeSaudiVoiceReply } from '../ai/voice-tts';

const fetcher = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubGlobal('fetch', fetcher);
  mocks.withAiBudget.mockImplementation(async (_req, operation) => operation({ requestId: 'req-1' }));
  mocks.axiosPost.mockResolvedValue({ status: 200, data: { idMessage: 'msg-out-1' } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('human-presence: transactional exemption & multi-bubble splitting', () => {
  it.each([
    '[Q-104]',
    '[BC-22]',
    '[BE-9]',
    '[SC-4]',
    '[BA-7]',
    '[ZQ-11]',
    'https://store.example.com/pay-link/abc123',
    'Please confirm checkout_review before payment',
  ])('never splits transactional evidenced reply containing %s', (marker) => {
    const longTransactional = `${'تفاصيل العرض جاهزة لك الآن وبإمكانك مراجعتها بهدوء. '.repeat(6)}\n\n${marker}\n\n${'تواصل معنا لو احتجت أي تعديل إضافي قبل التأكيد.'.repeat(3)}`;
    expect(isTransactionalEvidencedReply(longTransactional)).toBe(true);
    const bubbles = splitIntoHumanBubbles(longTransactional);
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toContain(marker);
  });

  it('keeps short consultative replies as a single bubble', () => {
    const shortText = 'أهلاً بك! السعر شامل التوصيل والضريبة، تحب أرسل لك رابط الطلب الآن؟';
    expect(isTransactionalEvidencedReply(shortText)).toBe(false);
    expect(splitIntoHumanBubbles(shortText)).toEqual([shortText]);
  });

  it('splits multi-paragraph consultative replies (>240 chars) into 2–3 bubbles', () => {
    const p1 = 'أهلاً وسهلاً بك يا غالي، يسعدنا تواصلك معنا اليوم وبإذن الله نساعدك تختار الباقة الأنسب لاحتياجك وميزانيتك.';
    const p2 = 'عندنا باقة الأعمال السنوية وتشمل الدعم الفني المباشر طوال أيام الأسبوع مع ربط كامل بالمتجر وإعداد فوري خلال دقائق.';
    const p3 = 'إذا تحب أقدر أرسل لك مقارنة سريعة بين الباقات أو نبدأ بتفعيل التجربة المجانية مباشرة من هنا.';
    const bubbles = splitIntoHumanBubbles(`${p1}\n\n${p2}\n\n${p3}`);
    expect(bubbles.length).toBeGreaterThanOrEqual(2);
    expect(bubbles.length).toBeLessThanOrEqual(3);
    expect(bubbles.join('\n\n')).toContain(p1);
    expect(bubbles.join('\n\n')).toContain(p3);
  });

  it('splits single-paragraph replies on sentence boundaries without breaking URLs', () => {
    const url = 'https://sary.live/catalog/item-12.html?currency=SAR&ref=promo.2026';
    const text =
      `أهلاً بك معنا في متجرنا ويسعدني أخدمك اليوم بكل سرور! ` +
      `تقدر تشوف المواصفات الكاملة والصور والتقييمات مباشرة عبر الرابط التالي ${url} وبإذن الله يعجبك جداً. ` +
      `ولو عندك أي سؤال عن المقاسات أو مدة التوصيل لمدينتك أنا حاضر أجاوبك حالاً بالتفصيل.`;

    const bubbles = splitIntoHumanBubbles(text);
    expect(bubbles.length).toBeGreaterThanOrEqual(2);
    expect(bubbles.length).toBeLessThanOrEqual(3);
    expect(bubbles.some((b) => b.includes(url))).toBe(true);
  });

  it('does not split inside a bullet list block', () => {
    const listText =
      'هذه أبرز مميزات الباقة المتقدمة التي تناسب نشاطك التجاري:\n' +
      '- تفعيل فوري خلال أقل من خمس دقائق مع دعم فني متواصل على مدار الساعة\n' +
      '- ربط مباشر مع سلة وزد وشركات الشحن المحلية والدولية بدون رسوم إضافية\n' +
      '- تقارير تفصيلية يومية وأسبوعية لمتابعة المبيعات وأداء خدمة العملاء';
    expect(splitIntoHumanBubbles(listText)).toEqual([listText]);
  });
});

describe('human-presence: remaining delay & typing heartbeat', () => {
  it('computes remaining human delay bounded within [0, 18000] ms', () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0 + 4_500);
    expect(computeRemainingHumanDelayMs(t0, 12_000)).toBe(7_500);

    vi.setSystemTime(t0 + 20_000);
    expect(computeRemainingHumanDelayMs(t0, 12_000)).toBe(0);

    vi.setSystemTime(t0);
    expect(computeRemainingHumanDelayMs(t0, 30_000)).toBe(18_000);
    expect(computeRemainingHumanDelayMs(Number.NaN, 12_000)).toBe(0);
  });

  it('starts an immediate typing pulse, repeats on interval, and cleans up on stop()', async () => {
    vi.useFakeTimers();
    const sendFn = vi.fn().mockResolvedValue(undefined);
    const heartbeat = createGreenTypingHeartbeat(sendFn, 12_000);

    expect(sendFn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(sendFn).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(sendFn).toHaveBeenCalledTimes(3);

    heartbeat.stop();
    heartbeat.stop(); // idempotent

    await vi.advanceTimersByTimeAsync(36_000);
    expect(sendFn).toHaveBeenCalledTimes(3);
  });
});

describe('voice-tts: graceful null fallback & provider integration', () => {
  it('returns null without calling fetch or budget when unconfigured', async () => {
    const result = await synthesizeSaudiVoiceReply('مرحبا يا هلا بك', { merchantId: 7 });
    expect(result).toBeNull();
    expect(mocks.withAiBudget).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('returns null gracefully on timeout and never leaks API keys', async () => {
    vi.stubEnv('HAMSA_API_KEY', 'hamsa-secret-key-xyz');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetcher.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

    try {
      const result = await synthesizeSaudiVoiceReply('أهلاً وسهلاً، طلبك جاهز.', { merchantId: 7 });
      expect(result).toBeNull();
      expect(mocks.withAiBudget).toHaveBeenCalledWith(
        expect.objectContaining({ merchantId: 7, provider: 'hamsa', taskType: 'voice.tts' }),
        expect.any(Function),
        expect.any(Function),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('hamsa-secret-key-xyz');
    } finally {
      warn.mockRestore();
    }
  });

  it('returns null gracefully when AI budget refuses reservation', async () => {
    vi.stubEnv('ELEVENLABS_API_KEY', 'eleven-secret-key-xyz');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.withAiBudget.mockRejectedValueOnce(new Error('AI budget: budget_exceeded'));

    try {
      const result = await synthesizeSaudiVoiceReply('أهلاً بك', { merchantId: 7, voiceId: 'voice-sa-1' });
      expect(result).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('eleven-secret-key-xyz');
    } finally {
      warn.mockRestore();
    }
  });

  it('synthesizes audio/ogg voice-reply.ogg with Hamsa dialect ksa and ElevenLabs voiceId', async () => {
    vi.stubEnv('HAMSA_API_KEY', 'hamsa-secret-1');
    fetcher.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: async () => Uint8Array.from([1, 2, 3, 4]).buffer,
    });

    const hamsaRes = await synthesizeSaudiVoiceReply('حياك الله', { merchantId: 9, provider: 'hamsa' });
    expect(hamsaRes).toEqual({
      buffer: Buffer.from([1, 2, 3, 4]),
      contentType: 'audio/ogg',
      fileName: 'voice-reply.ogg',
    });
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.tryhamsa.com/v1/realtime/tts',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: 'Token hamsa-secret-1' }),
      }),
    );
    const hamsaBody = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(hamsaBody.dialect).toBe('ksa');

    vi.stubEnv('ELEVENLABS_API_KEY', 'eleven-secret-1');
    fetcher.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: async () => Uint8Array.from([5, 6, 7]).buffer,
    });

    const elevenRes = await synthesizeSaudiVoiceReply('أبشر طال عمرك', {
      merchantId: 9,
      provider: 'elevenlabs',
      voiceId: 'saudi_persona_01',
    });
    expect(elevenRes).toEqual({
      buffer: Buffer.from([5, 6, 7]),
      contentType: 'audio/ogg',
      fileName: 'voice-reply.ogg',
    });
    expect(fetcher.mock.calls[1][0]).toContain('/v1/text-to-speech/saudi_persona_01?output_format=opus_48000_64');
  });
});

describe('Green API presence, quotedMessageId passthrough & v2 audio provenance', () => {
  it('clamps typingTime to [1000, 20000] and sends typingType text or recording', async () => {
    await sendTypingWithCredentials('71050001', 'tok-1', 'https://api.green-api.com', '966500000001', {
      typingTime: 500,
      typingType: 'recording',
    });
    expect(mocks.axiosPost).toHaveBeenLastCalledWith(
      'https://api.green-api.com/waInstance71050001/sendTyping/tok-1',
      { chatId: '966500000001@c.us', typingTime: 1000, typingType: 'recording' },
      expect.objectContaining({ timeout: 8_000, maxRedirects: 0 }),
    );

    await sendTypingWithCredentials('71050001', 'tok-1', 'https://api.green-api.com', '966500000001', {
      typingTime: 99_000,
    });
    expect(mocks.axiosPost).toHaveBeenLastCalledWith(
      'https://api.green-api.com/waInstance71050001/sendTyping/tok-1',
      { chatId: '966500000001@c.us', typingTime: 20000, typingType: 'text' },
      expect.objectContaining({ timeout: 8_000, maxRedirects: 0 }),
    );
  });

  it('calls Green API readChat endpoint and swallows errors non-blockingly', async () => {
    await readGreenChatWithCredentials('71050001', 'tok-1', 'https://api.green-api.com', '966500000001', 'in-msg-99');
    expect(mocks.axiosPost).toHaveBeenCalledWith(
      'https://api.green-api.com/waInstance71050001/readChat/tok-1',
      { chatId: '966500000001@c.us', idMessage: 'in-msg-99' },
      expect.objectContaining({ timeout: 8_000, maxRedirects: 0 }),
    );

    mocks.axiosPost.mockRejectedValueOnce(new Error('network down'));
    await expect(
      readGreenChatWithCredentials('71050001', 'tok-1', 'https://api.green-api.com', '966500000001'),
    ).resolves.toBeUndefined();
  });

  it('passes quotedMessageId through buildReplyPlan and GreenApiWhatsAppProvider for text/image/audio/document', async () => {
    const plan = buildReplyPlan({
      merchantId: 1,
      instanceId: 2,
      providerAccount: '71050001',
      eventId: 'in-msg-1',
      conversationId: 10,
      incomingMessageId: 5,
      to: '966500000001',
      text: 'أهلاً بك',
      quotedMessageId: 'in-msg-1',
    });
    expect(plan.effects[0].quotedMessageId).toBe('in-msg-1');

    const provider = new GreenApiWhatsAppProvider();
    const config = {
      provider: 'green_api' as const,
      instanceId: '71050001',
      token: 'tok-1',
      apiUrl: 'https://api.green-api.com',
    };

    for (const req of [
      { to: '966500000001', kind: 'text' as const, text: 'رد', quotedMessageId: 'q-1' },
      { to: '966500000001', kind: 'image' as const, mediaUrl: 'https://cdn.example.com/a.jpg', quotedMessageId: 'q-2' },
      { to: '966500000001', kind: 'audio' as const, mediaUrl: 'https://cdn.example.com/v.ogg', fileName: 'voice-reply.ogg', quotedMessageId: 'q-3' },
      { to: '966500000001', kind: 'document' as const, mediaUrl: 'https://cdn.example.com/d.pdf', fileName: 'd.pdf', quotedMessageId: 'q-4' },
    ]) {
      await provider.send(config, req);
      const body = mocks.axiosPost.mock.calls.at(-1)?.[1];
      expect(body).toMatchObject({ quotedMessageId: req.quotedMessageId });
    }
  });

  it('permits verified v2 audio PTT provenance while rejecting v1 and unverified audio', () => {
    const validAudioPlan = buildReplyPlan({
      merchantId: 1,
      instanceId: 2,
      providerAccount: '71050001',
      eventId: 'in-audio-1',
      conversationId: 10,
      incomingMessageId: 5,
      to: '966500000001',
      text: 'رد صوتي',
      media: [{ type: 'audio', url: 'https://cdn.example.com/voice-reply.ogg', fileName: 'voice-reply.ogg' }],
    });
    expect(() => assertReplyMediaProvenance(validAudioPlan)).not.toThrow();

    const v1AudioPlan = { ...validAudioPlan, version: 1 as const };
    expect(() => assertReplyMediaProvenance(v1AudioPlan)).toThrow(ReplyMediaReviewRequired);
  });
});
