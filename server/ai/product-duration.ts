export type ProductDurationEvidence = {
  name: string;
  nameAr?: string | null;
  description?: string | null;
  descriptionAr?: string | null;
  comparisonAnswer?: string;
};

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 1776))
    .replace(/٫/g, ".")
    .replace(/[\u064b-\u065f]/g, "")
    .replace(/[أإآ]/g, "ا");
}
function durations(text: string) {
  return Array.from(
    text.matchAll(/(\d+(?:\.\d+)?)\s*(ساعات|ساعه|ساعة|hours?\b|hrs?\b)/g),
    m => Number(m[1])
  );
}
const performance =
  /ثبات|يثبت|يدوم|تدوم|يبقى|تبقى|lasts?\b|longevity|wear time/;
export function unsupportedDurationReply(
  reply: string,
  customer: string,
  facts: readonly ProductDurationEvidence[] = []
) {
  const claim = normalize(reply);
  const comparison = facts.find(p => p.comparisonAnswer)?.comparisonAnswer;
  if (comparison && reply.trim() === comparison) return null;
  const requested = durations(claim);
  if (
    !requested.length ||
    (!performance.test(claim) && !performance.test(normalize(customer)))
  )
    return null;
  const named = facts.filter(p =>
    [p.name, p.nameAr].some(n => n && claim.includes(normalize(n)))
  );
  const selected = named.length ? named : facts;
  const evidence =
    selected.length === 1
      ? [selected[0].description, selected[0].descriptionAr]
          .filter((s): s is string => !!s)
          .flatMap(s => normalize(s).split(/[.!؟?\n]/))
      : [];
  // A range, a negation, or an "up to" qualifier cannot certify an unconditional duration.
  const condition =
    /على|عند|اذا|شرط|قماش|البشرة|الجلد|(?:\bon |\bif |\bwhen |\bskin\b|\bfabric\b)/;
  const exact = evidence
    .filter(
      s =>
        performance.test(s) &&
        !condition.test(s) &&
        !condition.test(claim) &&
        !/لا |ليس|غير |قد |حتى|بين|من\s*\d|الى|[-–]|up to|between|not |may |might /.test(
          s
        )
    )
    .flatMap(durations);
  if (requested.every(n => exact.includes(n))) return null;
  const claims = claim
    .split(/[.!؟?\n]/)
    .map(s => s.trim())
    .filter(s => durations(s).length);
  if (
    claims.length &&
    claims.every(s =>
      evidence.some(source => source.trim() === s && performance.test(s))
    )
  )
    return null;
  if (comparison) return comparison;
  return /[\u0600-\u06ff]/.test(customer)
    ? "ما عندي مدة موثّقة لهذا الخيار. كم ساعة تحتاجه يدوم معك؟"
    : "I don’t have a verified duration for this option. How long do you need it to last?";
}
