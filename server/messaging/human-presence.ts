const TRANSACTIONAL_MARKERS = [
  '[Q-',
  '[BC-',
  '[BE-',
  '[SC-',
  '[BA-',
  '[ZQ-',
  '/pay-link/',
  'checkout_review',
  'تم إنشاء طلب زد #',
  'رقم الطلب:',
  'الإجمالي:',
  'المجموع:',
] as const;

const URL_PATTERN = /https?:\/\/[^\s<>()]+/gi;
const LIST_LINE_PATTERN = /^\s*(?:[-*•▪▫▸‣]|\d+[.)])\s+/;
const STRUCTURED_PRICE_OFFER_PATTERN = /(?:\d[\d,.]*\s*(?:ر\.س|ريال|SAR)\b|\b(?:SAR|ر\.س)\s*\d[\d,.]*)/i;

/**
 * Returns true when a reply contains transactional evidence, checkout/Zid offers,
 * or structured payment/price breakdowns that must never be split across multiple bubbles.
 */
export function isTransactionalEvidencedReply(text: string): boolean {
  if (!text) return false;
  if (TRANSACTIONAL_MARKERS.some((marker) => text.includes(marker))) return true;
  if (STRUCTURED_PRICE_OFFER_PATTERN.test(text) && /(?:\n|https?:\/\/|تأكيد|رد بنعم|الخصم|الشحن)/i.test(text)) {
    return true;
  }
  return false;
}

function isBulletListBlock(block: string): boolean {
  const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const listLineCount = lines.filter((l) => LIST_LINE_PATTERN.test(l)).length;
  return listLineCount >= 2 || (lines.length === 1 && listLineCount === 1);
}

function maskUrls(input: string): { masked: string; urls: string[]; unmask: (value: string) => string } {
  const urls: string[] = [];
  const masked = input.replace(URL_PATTERN, (match) => {
    const token = `\uE000URL_${urls.length}\uE000`;
    urls.push(match);
    return token;
  });
  const unmask = (value: string) =>
    value.replace(/\uE000URL_(\d+)\uE000/g, (_, idx) => urls[Number(idx)] ?? '');
  return { masked, urls, unmask };
}

function splitSentencesSafe(masked: string): string[] {
  const sentences: string[] = [];
  let start = 0;

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '\n') {
      const piece = masked.slice(start, i).trim();
      if (piece) sentences.push(piece);
      start = i + 1;
      continue;
    }

    if (ch === '.' || ch === '!' || ch === '؟' || ch === '?') {
      // Skip consecutive punctuation (e.g. "..." or "!!")
      if (i + 1 < masked.length && '.!؟?'.includes(masked[i + 1])) {
        continue;
      }
      // Require whitespace after punctuation so decimals/URLs/abbreviations are never split
      if (i + 1 < masked.length && /\s/.test(masked[i + 1])) {
        // Avoid splitting after leading numbered marker like "1."
        const before = masked.slice(start, i).trim();
        if (ch === '.' && /^\d+$/.test(before)) {
          continue;
        }
        const piece = masked.slice(start, i + 1).trim();
        if (piece) sentences.push(piece);
        start = i + 1;
      }
    }
  }

  const tail = masked.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function balanceSegments(segments: string[], maxCount: number, joiner: string): string[] {
  const result = [...segments];
  while (result.length > maxCount) {
    let bestIdx = 0;
    let bestLen = Infinity;
    for (let i = 0; i < result.length - 1; i++) {
      const combined = result[i].length + result[i + 1].length;
      if (combined < bestLen) {
        bestLen = combined;
        bestIdx = i;
      }
    }
    const merged = `${result[bestIdx]}${joiner}${result[bestIdx + 1]}`;
    result.splice(bestIdx, 2, merged);
  }
  return result;
}

/**
 * Splits natural consultative Arabic/English replies (>240 chars) into 2–3 crisp
 * WhatsApp bubbles without breaking URLs, bullet lists, or transactional replies.
 */
export function splitIntoHumanBubbles(
  text: string,
  options?: { maxBubbles?: number; minCharsToSplit?: number },
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const maxBubbles = Math.max(1, Math.min(3, Math.floor(options?.maxBubbles ?? 3)));
  const minCharsToSplit = Math.max(0, options?.minCharsToSplit ?? 240);

  if (maxBubbles <= 1 || trimmed.length <= minCharsToSplit || isTransactionalEvidencedReply(trimmed)) {
    return [trimmed];
  }

  // 1. Prefer paragraph breaks (\n\n), keeping consecutive list paragraphs together
  const rawParagraphs = trimmed
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (rawParagraphs.length >= 2) {
    const mergedParagraphs: string[] = [];
    for (const para of rawParagraphs) {
      const prev = mergedParagraphs[mergedParagraphs.length - 1];
      if (prev && isBulletListBlock(prev) && isBulletListBlock(para)) {
        mergedParagraphs[mergedParagraphs.length - 1] = `${prev}\n\n${para}`;
      } else {
        mergedParagraphs.push(para);
      }
    }

    if (mergedParagraphs.length >= 2) {
      return balanceSegments(mergedParagraphs, maxBubbles, '\n\n');
    }
  }

  // 2. Single-paragraph fallback: never split inside a bullet list block
  if (trimmed.split('\n').some((line) => LIST_LINE_PATTERN.test(line))) {
    return [trimmed];
  }

  const { masked, urls, unmask } = maskUrls(trimmed);
  const rawSentences = splitSentencesSafe(masked).map(unmask).filter(Boolean);
  if (rawSentences.length < 2) {
    return [trimmed];
  }

  const targetCount = trimmed.length > 500 && maxBubbles >= 3 && rawSentences.length >= 3
    ? 3
    : Math.min(2, maxBubbles);

  const bubbles = balanceSegments(rawSentences, targetCount, ' ').filter(Boolean);
  if (bubbles.length < 2) {
    return [trimmed];
  }

  // Verify every URL remains intact inside at least one bubble
  for (const url of urls) {
    if (!bubbles.some((bubble) => bubble.includes(url))) {
      return [trimmed];
    }
  }

  return bubbles;
}

/**
 * Computes remaining human presence wait bounded within [0, 18000] ms.
 */
export function computeRemainingHumanDelayMs(startedAtMs: number, targetWindowMs: number): number {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(targetWindowMs)) return 0;
  return Math.max(0, Math.min(18_000, targetWindowMs - Math.max(0, Date.now() - startedAtMs)));
}

/**
 * Starts an immediate Green API typing/recording pulse and repeats at intervalMs
 * on an unref'd timer with guaranteed idempotent stop() cleanup.
 */
export function createGreenTypingHeartbeat(
  sendFn: () => Promise<void>,
  intervalMs = 12_000,
): { stop: () => void } {
  let stopped = false;

  const pulse = () => {
    if (stopped) return;
    try {
      Promise.resolve(sendFn()).catch(() => {});
    } catch {
      // Non-blocking typing heartbeat
    }
  };

  pulse();
  const safeIntervalMs = Number.isFinite(intervalMs) ? Math.max(1_000, Math.floor(intervalMs)) : 12_000;
  const timer = setInterval(pulse, safeIntervalMs);
  timer.unref?.();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
