/** Attribute only ledger entries first observed in this buyer's turn. */
export function finalizeScenarioEvidence(entry, sellerModel) {
  const finalUsage = new Map(entry.usageAtEnd.map(row => [row.reservation_key, row]));
  for (const turn of entry.turns) {
    turn.usage = turn.usage.map(row => finalUsage.get(row.reservation_key) ?? row);
    const settled = task => turn.usage.some(row => row.task_type === task && row.provider === 'openai'
      && row.model === sellerModel && row.state === 'settled');
    turn.liveUnderstanding = turn.understanding?.state === 'ready' && settled('sari.customer.intent');
    turn.liveSellerDraft = turn.draft?.source === 'model' && settled('sari.reply');
  }
  entry.allBuyerRepliesVerifiedAsModelText = entry.turns.length > 0
    && entry.turns.every(turn => turn.liveSellerDraft && turn.finalText === 'model');
}

/** Only the unchanged-catalog negotiation is expected to finish with model wording on every turn. */
export function verifyNegotiationBaseline(entry) {
  if (entry?.id !== 'negotiation' || entry.turns.length !== 3 || !entry.allBuyerRepliesVerifiedAsModelText) return false;
  const [opening, objection, ceiling] = entry.turns;
  if (!entry.turns.every(t => t.liveUnderstanding)) return false;
  const { premium, daily } = entry.productIds;
  const original = opening.catalog.find(p => p.id === premium);
  const alternative = ceiling.catalog.find(p => p.id === daily);
  const decision = ceiling.understanding?.analysis;
  const plan = decision?.budgetAlternative;
  const fit = decision?.qualification?.productFit?.find(p => p.productId === daily);
  const offer = [opening, objection].find(turn => turn.outgoingMessageId === plan?.offerMessageId);
  const text = ceiling.reply.normalize('NFKC').replace(/[٠-٩]/g, d => String(d.charCodeAt(0)-1632))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0)-1776)).replace(/٫/g,'.').replace(/[\u200e\u200f]/g,'');
  const quotedSar = Array.from(text.matchAll(/(?:\bSAR\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:ريال|ر\.س|SAR\b))/gi), m => Math.round(Number(m[1] || m[2])*100));
  return Boolean(original && alternative && opening.reply.includes(original.name) && objection.understanding.analysis.objection === 'price'
    && offer && offer.reply.includes(original.name) && plan?.offeredProductId === premium && plan.alternativeProductId === daily
    && plan.currency === alternative.currency && alternative.stock > 0 && fit?.priceEvidence?.currency === plan.currency
    && fit.priceEvidence.ceilingMinor === 30000 && fit.priceEvidence.unitMinor === Number(alternative.priceMinor)
    && fit.priceEvidence.unitMinor > 0 && fit.priceEvidence.unitMinor <= fit.priceEvidence.ceilingMinor
    && ceiling.reply.includes(alternative.name) && ceiling.reply.includes(original.name) && quotedSar.includes(fit.priceEvidence.unitMinor));
}
