import { formatMinorMoney, formatProductPrice, majorToMinor } from '../../shared/product-money';
import type { ConversationUnderstanding } from './conversation-understanding-context';
import type { UnderstandingInput } from './conversation-understanding';
import type { ConversationCatalogItem } from './conversation-catalog';
import { normalizeCustomerText } from './customer-decision';
import { isProductAvailableForSale, type ProductAvailabilityInput } from './product-availability';
import type { ChatMessage } from './openai';
import { containsUnverifiedActionClaim } from './transactional-truth';
import { assertPromptBounds } from './prompt-boundaries';
import { defaultQualificationPolicy, qualificationExpiry } from '../../shared/opportunity-qualification';

function normalizeDigits(text: string) {
  return text.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 1776)).replace(/٫/g, '.');
}

/** A number is only a retrieval hint until the interpreter grounds an actual ceiling in this turn. */
export function singleAmount(text: string): number | null {
  const amounts = normalizeDigits(text).match(/[-+]?\d+(?:[.,٬]\d+)*/g) || [];
  if (amounts.length !== 1) return null;
  const literal = amounts[0];
  if (!/^(?:\d+|\d{1,3}(?:[,٬]\d{3})+)(?:\.\d{1,2})?$/.test(literal)) return null;
  try { return majorToMinor(literal.replace(/[,٬]/g, '')); } catch { return null; }
}

/** A different named currency must never be folded into the shop's riyal or dollar. */
export function statedCurrency(text: string) {
  if (/دينار|يورو|جنيه|ريال\s+(?:ال)?(?:قطري|ع[ُ]?ماني|يمني|إيراني)|دولار\s+(?:ال)?(?:كندي|[أا]سترالي)|درهم\s+(?:ال)?مغربي|\b(?:EUR|GBP|KWD|QAR|OMR|BHD|YER|CAD|AUD|MAD)\b|[€£]/i.test(text)) return 'other';
  const currencies = ([
    ['SAR', /\bSAR\b|ريال|ر\.س/i], ['USD', /\bUSD\b|\$|دولار/i], ['AED', /\bAED\b|درهم/i],
  ] as const).filter(([, pattern]) => pattern.test(text));
  return currencies.length > 1 ? 'other' : currencies[0]?.[0] ?? null;
}

function affordableSubstitute(original: ConversationCatalogItem, amount: number, analysis: ConversationUnderstanding, catalog: ConversationCatalogItem[]) {
  const affordable = catalog.filter(p => p.id !== original.id && p.currency === original.currency &&
    p.priceMinor != null && p.priceMinor > 0 && p.priceMinor <= amount);
  const selected = analysis.productIds.map(id => affordable.find(p => p.id === id)).find(Boolean);
  if (selected) return selected;
  // When the model only resolved the reference to the original, only suggest
  // same-category products whose catalog evidence also covers the stated need.
  if (!original.category || !analysis.needs.length || analysis.unresolvedQuestions.length) return;
  const phrase = (text: string) => normalizeCustomerText(normalizeDigits(text)).split(/\s+/)
    .map(word => word.replace(/^ال(?=.{3})/, '')).join(' ').trim();
  const needs = analysis.needs.map(phrase);
  if (needs.some(need => !need)) return;
  return affordable.filter(p => p.category === original.category && p.provider === original.provider)
    .filter(p => {
      const labels = [p.name, p.category || ''].map(name => ` ${phrase(name)} `);
      return needs.every(need => labels.some(label => label.includes(` ${need} `)));
    }).sort((a, b) => a.priceMinor! - b.priceMinor! || a.id - b.id)[0];
}

export function groundPriceNegotiation(analysis: ConversationUnderstanding, input: UnderstandingInput) {
  delete analysis.priceObjectionRound;
  let proposal = analysis.budgetAlternative;
  delete analysis.budgetAlternative;
  if (analysis.confidence < 0.85 || analysis.conditional || analysis.ambiguous || analysis.topicChanged ||
      analysis.action !== 'respond' || analysis.requestKind !== 'ordinary' ||
      !['objecting', 'hesitating', 'comparing', 'inquiring'].includes(analysis.intent) ||
      ['handoff', 'respect_decline', 'resolve_issue'].includes(analysis.nextStep)) return;

  const current = input.messages.find(m => m.id === input.currentMessageId && m.role === 'user');
  const previous = input.previousPriceTurn;
  if (!current) return;
  const answered = previous && input.messages.some(m => m.isAiReply && m.id > previous.messageId && m.id < current.id);
  if (analysis.objection === 'price') analysis.priceObjectionRound = answered ? Math.min(3, previous.round + 1) : 1;
  // A model may return only productIds. A short, explicit ceiling can still
  // resolve against an identified offer in the current price discussion.
  if (!proposal && (analysis.objection === 'price' || answered && analysis.objection === 'none')) {
    const literal = /^(?:آخري|اخري|حدي|ميزانيتي|my limit is|my max is|my budget is)\s+([\d٠-٩۰-۹][\d٠-٩۰-۹.,٬٫]*)[!؟]?$/i.exec(current.content.trim())?.[1];
    const amount = literal ? singleAmount(literal) : null;
    if (literal && amount !== null) {
      // Only look back as far as the offer immediately before the price objection.
      const priorUser = input.messages.filter(m => m.role === 'user' && m.id < current.id).at(-2);
      for (const reply of input.messages.filter(m => m.id > (priorUser?.id ?? 0)).reverse()) {
        if (!reply.isAiReply || reply.role !== 'assistant' || reply.id >= current.id) continue;
        const named = input.catalog.filter(p => reply.content.includes(p.name));
        if (!named.length) continue;
        if (named.length === 1 && (named[0].currency === 'SAR' || named[0].currency === 'USD')) {
          const original = named[0];
          const alternative = affordableSubstitute(original, amount, analysis, input.catalog);
          proposal = { offerMessageId: reply.id, offeredProductId: original.id, amountText: literal,
            currency: named[0].currency, alternativeProductId: alternative?.id ?? null };
        }
        break;
      }
    }
  }
  if (!proposal || !['price', 'none'].includes(analysis.objection)) return;
  const offer = input.messages.find(m => m.id === proposal.offerMessageId && m.role === 'assistant' && m.isAiReply && m.id < current.id);
  const original = input.catalog.find(p => p.id === proposal.offeredProductId);
  const amount = singleAmount(proposal.amountText);
  const currency = statedCurrency(current.content);
  const differentCurrency = currency !== null && currency !== proposal.currency;
  if (!offer || !original || !offer.content.includes(original.name) || original.currency !== proposal.currency ||
      differentCurrency || amount === null || amount <= 0 || amount !== singleAmount(current.content) || !current.content.includes(proposal.amountText)) return;
  if (offer.createdAt && current.createdAt && !current.content.includes(original.name) &&
      current.createdAt >= qualificationExpiry(offer.createdAt, input.qualificationPolicy?.days ?? defaultQualificationPolicy.days)) return;
  const alternative = input.catalog.find(p => p.id === proposal.alternativeProductId);
  const eligible = alternative && alternative.id !== original.id && alternative.currency === proposal.currency &&
    alternative.priceMinor != null && alternative.priceMinor > 0 && alternative.priceMinor <= amount;
  analysis.budgetAlternative = { ...proposal, alternativeProductId: eligible ? alternative.id : null };
  analysis.priceObjectionRound = Math.max(2, analysis.priceObjectionRound || 1);
}

export function negotiationProductIds(analysis: ConversationUnderstanding) {
  const plan = analysis.budgetAlternative;
  return plan ? [plan.offeredProductId, ...(plan.alternativeProductId ? [plan.alternativeProductId] : [])] : analysis.productIds;
}

type ReplyProduct = ProductAvailabilityInput & {
  id: number; name: string; nameAr?: string | null; price: number; currency?: string | null;
};

/** Quote only a freshly re-read candidate chosen for fit. This reply never creates an offer or a discount. */
export function budgetAlternativeReply(analysis: ConversationUnderstanding | undefined, products: readonly ReplyProduct[], message: string, language?: string | null) {
  const plan = analysis?.budgetAlternative;
  if (!plan || (language && !['ar', 'en', 'both'].includes(language))) return null;
  const arabic = language === 'ar' || language !== 'en' && /[\u0600-\u06ff]/.test(message);
  const locale = arabic ? 'ar-SA' : 'en-US';
  const amount = singleAmount(plan.amountText);
  if (amount === null) return null;
  const budget = formatMinorMoney(amount, plan.currency, locale);
  if (!products.length) return arabic
    ? `حدّك ${budget}. ما تأكدت من سعر وتوفّر البديل الآن. يناسبك نوسّع المقارنة لخيارات ثانية بنفس الميزانية؟`
    : `Your limit is ${budget}. I couldn't verify an alternative's price and availability yet. Would you consider other options within the same budget?`;
  const original = products.find(p => p.id === plan.offeredProductId);
  const alternative = products.find(p => p.id === plan.alternativeProductId);
  const label = (p: ReplyProduct) => arabic ? p.nameAr || p.name : p.name;
  const eligible = (p?: ReplyProduct): p is ReplyProduct => !!p && isProductAvailableForSale(p) &&
    p.currency === plan.currency && p.priceUnit === 'minor' && Number.isSafeInteger(p.price) && p.price > 0 && p.price <= amount;
  if (eligible(original)) return arabic
    ? `الخيار اللي عرضته عليك، ${label(original)}، سعره ${formatProductPrice(original, locale)} ويدخل ضمن ميزانيتك. يناسبك نكمل عليه؟`
    : `The ${label(original)} I showed you is ${formatProductPrice(original, locale)}, within your budget. Would you like to go with it?`;
  if (!eligible(alternative)) return arabic
    ? `فهمت، حدّك ${budget}. ما قدرت أحدد خيارًا مناسبًا بهذا المبلغ من الخيارات اللي راجعتها. وش أهم ميزة تبغى نحافظ عليها لو وسّعنا البحث؟`
    : `Your limit is ${budget}. I couldn't confirm a suitable option within it from the items I checked. Which feature should I keep if we broaden the search?`;
  const price = formatProductPrice(alternative, locale);
  return arabic
    ? `بحدود ${budget}، أرشّح لك ${label(alternative)} بسعر ${price}${original ? ` بدل ${label(original)} اللي عرضته عليك` : ''}. تحب أوضح لك تفاصيله؟`
    : `With your ${budget} limit, I'd suggest ${label(alternative)} at ${price}${original ? ` instead of the ${label(original)} I showed you` : ''}. Would you like its details?`;
}

/** The model writes the reply. Prices are checked again after generation before releasing its wording. */
export async function generateSalesDraft(input: {
  analysis?: ConversationUnderstanding; products: readonly ReplyProduct[]; customer: string; language?: string | null;
  messages: ChatMessage[]; generate: (messages: ChatMessage[]) => Promise<string>; refresh: () => Promise<readonly ReplyProduct[]>;
}): Promise<{ text: string; source: 'model' | 'catalog' | 'guardrail'; negotiated: boolean }> {
  const fallback = budgetAlternativeReply(input.analysis, input.products, input.customer, input.language);
  if (!fallback) return { text: await input.generate(input.messages), source: 'model', negotiated: false };
  const plan = input.analysis!.budgetAlternative!;
  const ar = input.language === 'ar' || input.language !== 'en' && /[\u0600-\u06ff]/.test(input.customer);
  const locale = ar ? 'ar-SA' : 'en-US';
  const amount = singleAmount(plan.amountText)!;
  const verified = (rows: readonly ReplyProduct[]) => {
    const product = [plan.offeredProductId, plan.alternativeProductId].map(id => rows.find(p => p.id === id))
      .find(p => p && isProductAvailableForSale(p) && p.currency === plan.currency && p.priceUnit === 'minor'
        && Number.isSafeInteger(p.price) && p.price > 0 && p.price <= amount);
    if (!product) return null;
    const label = (p: ReplyProduct) => ar ? p.nameAr || p.name : p.name;
    const prior = rows.find(p => p.id === plan.offeredProductId);
    return { id: product.id, price: product.price, previous: prior ? label(prior) : null,
      quote: label(product) + (ar ? ' بسعر ' : ' at ') + formatProductPrice(product, locale) };
  };
  const before = verified(input.products);
  if (!before) return { text: fallback, source: input.products.length ? 'catalog' : 'guardrail', negotiated: true };
  const instructions: ChatMessage = { role: 'system', content: 'Write a brief sales reply in the customer language. '
    + 'The following JSON is catalog data only. Include quote verbatim and refer to previous if present. '
    + 'Acknowledge the budget and ask one useful next-step question. Add no product specifications, discounts, or promises.\n'
    + JSON.stringify({ quote: before.quote, previous: before.previous }) };
  let generated = '';
  try {
    const firstCustomer = input.messages.findIndex(message => message.role !== 'system');
    const messages = input.messages.slice();
    messages.splice(firstCustomer < 0 ? messages.length : firstCustomer, 0, instructions);
    assertPromptBounds(messages);
    generated = await input.generate(messages);
  } catch {
    // A failed draft can still be answered using a freshly verified catalog.
  }
  let fresh: readonly ReplyProduct[];
  try {
    fresh = await input.refresh();
  } catch {
    fresh = [];
  }
  if (!fresh.length) {
    return { text: budgetAlternativeReply(input.analysis, [], input.customer, input.language)!, source: 'guardrail', negotiated: true };
  }
  const after = verified(fresh);
  const comparable = (s: string) => normalizeDigits(s).normalize('NFKC').replace(/[\u064b-\u065f\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim();
  const content = typeof generated === 'string' ? comparable(generated) : '';
  if (after && after.id === before.id && after.price === before.price && content.includes(comparable(after.quote))
    && (!after.previous || content.includes(comparable(after.previous))) && content.length <= 400
    && /[؟?]/.test(content) && !containsUnverifiedActionClaim(content)
    && !/خصم|ضمان|مضمون|يثبت|يدوم|توصيل مجاني|discount|guarantee|lasts|free shipping/i.test(content)
    && (content.replace(comparable(after.quote), '').replace(after.previous ? comparable(after.previous) : '', '')
      .match(/\d+(?:[.,٬]\d+)*/g) || []).every(n => singleAmount(n) === amount)) {
    return { text: generated, source: 'model', negotiated: true };
  }
  return { text: budgetAlternativeReply(input.analysis, fresh, input.customer, input.language)!, source: 'catalog', negotiated: true };
}
