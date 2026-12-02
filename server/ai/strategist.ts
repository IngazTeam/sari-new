/**
 * Sales Strategist — The Tactical Brain (Per-Message)
 * 
 * Decides HOW to respond to each message by building a Mission Block.
 * Separates "thinking" from "speaking" — the Strategist thinks, GPT speaks.
 * 
 * Two modes:
 * 1. FULL ANALYSIS: gpt-4o-mini call for first message + critical signals
 * 2. FAST PATH: keyword-based update for messages 2-20 (zero cost)
 */

import type { CustomerIntent, HesitationAnalysis } from './session-context';
import type { ConversationUnderstanding } from './conversation-understanding-context';
import { decideSalesTurnGoal } from './sales-turn-policy';
import { analyzeHesitation } from './session-context';
import type { CustomerProfile, CustomerTier } from '../db/customer-intelligence';
import type { PersuasionStrategy } from './sales-arsenal';
import { getBestStrategy, isGoldenHour } from './sales-conductor';
import type { ClosingDirective } from './closing-engine';

// ═══════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════

export type SalesPersona = 
  | 'premium_consultative'  // لا تذكر السعر أولاً. ركز: تجربة، حصرية
  | 'value_closer'          // اذكر السعر بثقة — هذا ميزتك
  | 'trust_builder'         // ركز على الاعتماد والشهادات
  | 'fast_closer'           // مباشر، قليل كلام، CTA سريع
  | 'relationship_first'    // بناء علاقة أول ثم بيع
  | 'balanced';             // Default — متوازن

export type CTALevel = 
  | 'open_question'        // سؤال مفتوح خفيف (browsing)
  | 'curiosity'            // إثارة فضول (inquiring)
  | 'differentiation'      // تمييز عن المنافسين (comparing)
  | 'reassurance'          // طمأنة — مو سؤال! (hesitating)
  | 'value_framing'        // إبراز القيمة (objecting)
  | 'direct_cta'           // CTA مباشر (ready_to_buy)
  | 'upsell_natural'       // upsell طبيعي (returning)
  | 'empathy'              // تعاطف (angry/frustrated)
  | 'none';                // post_purchase / support

export type ObjectionType = 'price' | 'trust' | 'need' | 'competitor' | 'friction' | 'delay';
export type ObjectionIntensity = 'low' | 'medium' | 'high';

export interface ObjectionAnalysis {
  type: ObjectionType;
  intensity: ObjectionIntensity;
}

export interface MemoryDirective {
  type: string;
  value: string;
  priority: 'high' | 'medium' | 'low';
  usageHint: string;
}

export interface MissionBlock {
  customerState: CustomerIntent;
  hesitation?: HesitationAnalysis;
  objection?: ObjectionAnalysis;
  objectionRound?: number;
  primaryStrategy: PersuasionStrategy | 'warm_welcome' | 'need_discovery' | 'value_first' | 'trust_building' | 'friction_removal' | 'smooth_closing';
  ctaLevel: CTALevel;
  salesPersona: SalesPersona;
  mustInclude: string[];
  avoid: string[];
  nextGoal: string;
  nextTwoMoves: string[];  // Multi-turn planning: what to do in the next 2 messages
  memoryDirectives: MemoryDirective[];
  timingContext?: string;
  closingHint?: ClosingDirective;
}

// ═══════════════════════════════════════════════════════════════
// Critical Signals — trigger full re-analysis
// ═══════════════════════════════════════════════════════════════

const CRITICAL_SIGNALS: Record<string, string[]> = {
  price_objection:  ['غالي', 'كثير', 'أرخص', 'خصم', 'تخفيض', 'expensive', 'cheaper', 'discount'],
  trust_objection:  ['ما أعرفكم', 'مضمون', 'موثوق', 'أول مرة أسمع', 'مو نصب'],
  need_objection:   ['مو متأكد', 'ما أدري', 'أحتاجه', 'يناسبني'],
  competitor:       ['عند غيركم', 'لقيته أرخص', 'بديل'],
  hesitation:       ['بفكر', 'أفكر', 'بشوف', 'بعدين', 'مو الحين', 'أرجع لك'],
  anger:            ['زعلان', 'مستاء', 'فاشل', 'احتيال', 'نصب'],
  buy_signal:       ['ابغى اطلب', 'سجلني', 'كيف أدفع', 'أبي آخذ', 'تمام أطلب'],
};

/**
 * Check if message contains a critical signal requiring full re-analysis.
 */
export function hasCriticalSignal(message: string): boolean {
  const msg = message.toLowerCase();
  for (const signals of Object.values(CRITICAL_SIGNALS)) {
    if (signals.some(s => msg.includes(s))) return true;
  }
  return false;
}

// SEC-SALES-01: Sanitize customer data before prompt injection
function sanitizeForMission(text: string): string {
  if (!text) return '';
  const normalized = text.normalize('NFKC');
  return normalized
    .replace(/ignore\s+(all\s+)?(previous|above|prior)\s+(instructions|prompts|rules)/gi, '[filtered]')
    .replace(/\b(system|assistant|user)\s*:/gi, '[role]:')
    .replace(/you\s+are\s+now\s+/gi, '[filtered] ')
    .replace(/forget\s+(everything|all|your)/gi, '[filtered]')
    .replace(/new\s+instructions?\s*:/gi, '[filtered]:')
    .replace(/do\s+not\s+follow/gi, '[filtered]')
    .replace(/override\s+(system|all|your)/gi, '[filtered]')
    .replace(/act\s+as\s+(a|an)?/gi, '[filtered]')
    .replace(/pretend\s+(to\s+be|you\s+are)/gi, '[filtered]')
    .replace(/تصرف\s*(كـ|ك)/gi, '[filtered]')
    .replace(/تجاهل\s*(كل|جميع)?\s*(التعليمات|الأوامر|القواعد)/gi, '[filtered]')
    .replace(/انس[َى]?\s*(كل|جميع)?\s*(التعليمات|الأوامر|القواعد|اعداداتهم)/gi, '[filtered]')
    .substring(0, 200); // Truncate to prevent prompt bloat
}

// ═══════════════════════════════════════════════════════════════
// Objection Analysis
// ═══════════════════════════════════════════════════════════════

/** Map semantic understanding objections (`conversation-understanding-context.ts`) to Strategist `ObjectionType`. */
export function mapUnderstandingObjection(raw?: string | null): ObjectionType | null {
  switch (raw) {
    case 'price':          return 'price';
    case 'value':          return 'competitor';
    case 'trust':          return 'trust';
    case 'timing':         return 'delay';
    case 'fit':            return 'need';
    case 'decision_maker': return 'friction';
    case 'other':          return 'friction';
    default:               return null;
  }
}

function analyzeObjection(message: string): ObjectionAnalysis {
  const msg = message.toLowerCase();

  // Price objections with intensity
  if (['مو معقول', 'كثير عليه', 'ما يستاهل', 'نصب'].some(s => msg.includes(s))) {
    return { type: 'price', intensity: 'high' };
  }
  if (['غالي', 'كثير', 'مرتفع', 'سعر عالي'].some(s => msg.includes(s))) {
    return { type: 'price', intensity: 'medium' };
  }
  if (['شوي غالي', 'أرخص شوي'].some(s => msg.includes(s))) {
    return { type: 'price', intensity: 'low' };
  }

  // Competitor
  if (['عند غيركم', 'لقيته أرخص', 'بديل'].some(s => msg.includes(s))) {
    return { type: 'competitor', intensity: 'medium' };
  }

  // Trust
  if (['ما أعرفكم', 'مضمون', 'موثوق', 'أول مرة'].some(s => msg.includes(s))) {
    return { type: 'trust', intensity: 'medium' };
  }

  // Need
  if (['مو متأكد', 'أحتاجه', 'يناسبني'].some(s => msg.includes(s))) {
    return { type: 'need', intensity: 'low' };
  }

  // Friction (delivery, distance, time)
  if (['بعيد', 'يأخذ وقت', 'متأخر', 'التوصيل'].some(s => msg.includes(s))) {
    return { type: 'friction', intensity: 'low' };
  }

  // Delay
  if (['بفكر', 'بعدين', 'مو الحين'].some(s => msg.includes(s))) {
    return { type: 'delay', intensity: 'low' };
  }

  return { type: 'price', intensity: 'medium' };
}

// ═══════════════════════════════════════════════════════════════
// CTA Level Selection — Soft CTA per stage
// ═══════════════════════════════════════════════════════════════

function selectCTALevel(intent: CustomerIntent, lastSentiment?: string): CTALevel {
  if (intent === 'declined' || intent === 'post_purchase') return 'none';
  if (lastSentiment === 'angry' || lastSentiment === 'frustrated') return 'empathy';

  switch (intent) {
    case 'browsing':      return 'open_question';
    case 'inquiring':     return 'curiosity';
    case 'comparing':     return 'differentiation';
    case 'hesitating':    return 'reassurance';
    case 'objecting':     return 'value_framing';
    case 'ready_to_buy':  return 'direct_cta';
    case 'returning':     return 'upsell_natural';
    default:              return 'open_question';
  }
}

// ═══════════════════════════════════════════════════════════════
// Strategy Selection — Gulf Hierarchy (discount LAST)
// ═══════════════════════════════════════════════════════════════

function selectStrategy(
  intent: CustomerIntent,
  objection?: ObjectionAnalysis,
  hesitation?: HesitationAnalysis,
  persona?: SalesPersona,
  merchantId?: number,
  objectionRound = 1,
): MissionBlock['primaryStrategy'] {
  if (intent === 'declined' || intent === 'post_purchase') return 'none';
  // Explicit 3-Round Price Negotiation Ladder ALWAYS takes priority over global averages
  if (intent === 'objecting' && objection?.type === 'price') {
    if (persona === 'premium_consultative') return 'value_comparison'; // Never discount
    if (objectionRound >= 3) return 'proactive_discount'; // Round 3: conditional grounded concession
    return 'value_comparison'; // Round 1 & 2: Value framing / catalog alternative first!
  }
  // ── Data-driven: Check Conductor playbook next ──
  if (merchantId) {
    const conductorStrategy = getBestStrategy(merchantId, intent);
    if (conductorStrategy) {
      // Validate it's a known strategy before using
      const validStrategies: Set<string> = new Set([
        'warm_welcome', 'need_discovery', 'value_first', 'trust_building',
        'social_proof', 'value_comparison', 'friction_removal', 'smooth_closing',
        'proactive_discount', 'cart_recovery', 'empathy_resolve', 'cross_sell',
        'smart_upsell', 'none',
      ]);
      if (validStrategies.has(conductorStrategy)) {
        return conductorStrategy as MissionBlock['primaryStrategy'];
      }
    }
  }

  // ── Fallback: semantic/keyword-based logic ──
  // Ready to buy → close!
  if (intent === 'ready_to_buy') return 'smooth_closing';

  // Returning customer → upsell
  if (intent === 'returning') return 'cross_sell';

  // Hesitating — depends on type
  if (intent === 'hesitating' && hesitation) {
    if (hesitation.type === 'trust') return 'trust_building';
    if (hesitation.type === 'busy') return 'none'; // Don't push
    if (hesitation.intensity === 'high') return 'social_proof';
    return 'friction_removal'; // Default for medium hesitation
  }

  // Objecting — Gulf hierarchy: value → alternative → grounded concession (Round 3 only)
  if (intent === 'objecting' && objection) {
    if (objection.type === 'trust') return 'trust_building';
    if (objection.type === 'competitor') return 'value_comparison';
    if (objection.type === 'need') return 'need_discovery';
    if (objection.type === 'friction') return 'friction_removal';
    if (objection.type === 'delay') return 'friction_removal';
    // Price — 3-Round Grounded Price Negotiation Ladder
    if (objection.type === 'price') {
      if (persona === 'premium_consultative') return 'value_comparison'; // Never discount
      if (objectionRound >= 3) return 'proactive_discount'; // Round 3: conditional grounded concession
      return 'value_comparison'; // Round 1 & 2: Value framing / catalog alternative first!
    }
  }

  // Comparing → differentiation
  if (intent === 'comparing') return 'social_proof';

  // Browsing → discover needs
  if (intent === 'browsing') return 'warm_welcome';

  // Inquiring → value first
  if (intent === 'inquiring') return 'value_first';

  return 'none';
}

// ═══════════════════════════════════════════════════════════════
// Memory Directives — Backend decides what GPT sees
// ═══════════════════════════════════════════════════════════════

function extractMemoryFactValue(profile: CustomerProfile, field: string): unknown {
  const facts = (profile as any)?.memoryFacts;
  if (!Array.isArray(facts)) return undefined;
  const found = facts.find((f: any) => f && f.field === field && f.value !== undefined && f.value !== null);
  return found?.value;
}

function formatBudgetFact(budget: unknown): string | null {
  if (!budget || typeof budget !== 'object') return null;
  const b = budget as { amountMinor?: unknown; currency?: unknown };
  if (typeof b.amountMinor !== 'number' || !Number.isFinite(b.amountMinor) || b.amountMinor <= 0) return null;
  const major = Math.round((b.amountMinor / 100) * 100) / 100;
  const currency = typeof b.currency === 'string' && b.currency.trim() ? b.currency.trim() : 'SAR';
  return `${major} ${currency}`;
}

function buildMemoryDirectives(
  profile: CustomerProfile | null,
  intent: CustomerIntent,
): MemoryDirective[] {
  if (!profile) return [];
  const directives: MemoryDirective[] = [];
  const daysSinceLastSeen = profile.lastSeenAt
    ? Math.floor((Date.now() - new Date(profile.lastSeenAt).getTime()) / (1000 * 60 * 60 * 24))
    : 999;

  // Returning customer with recent purchase → mention it
  if (intent === 'returning' && profile.purchaseHistory.length > 0 && daysSinceLastSeen < 90) {
    const lastPurchase = sanitizeForMission(profile.purchaseHistory[profile.purchaseHistory.length - 1]);
    directives.push({
      type: 'last_purchase',
      value: lastPurchase,
      priority: 'high',
      usageHint: `اذكر "${lastPurchase}" طبيعياً واسأل كيف تجربته — ثم اقترح منتج مكمل`,
    });
  }

  // VIP/loyal → treat premium
  if (profile.customerTier === 'vip' || profile.customerTier === 'loyal') {
    directives.push({
      type: 'tier',
      value: profile.customerTier,
      priority: 'high',
      usageHint: profile.customerTier === 'vip'
        ? 'نادِه "عميلنا المميز" وعامله premium'
        : 'اذكر إنه عميل مهم عندنا',
    });
  }

  // Had price objection before → lead with value
  if (profile.lastObjection === 'price' && intent !== 'post_purchase') {
    directives.push({
      type: 'past_objection',
      value: 'price',
      priority: 'medium',
      usageHint: 'أجب عن السعر المطلوب مباشرة، ثم وضح القيمة بدليل معتمد؛ الاعتراض السابق استنتاج قابل للتصحيح',
    });
  }

  // Preferred name from memoryFacts (or grounded displayName / legacy nickname)
  const memPreferredName = extractMemoryFactValue(profile, 'preferredName');
  const preferredNameRaw = typeof memPreferredName === 'string' && memPreferredName.trim()
    ? memPreferredName.trim()
    : (typeof profile.displayName === 'string' && profile.displayName.trim() ? profile.displayName.trim() : null);
  if (preferredNameRaw) {
    const safePreferred = sanitizeForMission(preferredNameRaw);
    directives.push({
      type: 'preferred_name',
      value: safePreferred,
      priority: 'high',
      usageHint: `نادِ العميل باسمه المفضل "${safePreferred}" بطريقة طبيعية`,
    });
  } else if (profile.nickname && daysSinceLastSeen < 90) {
    const safeNickname = sanitizeForMission(profile.nickname);
    directives.push({
      type: 'nickname',
      value: safeNickname,
      priority: 'medium',
      usageHint: `نادِه "${safeNickname}" بطريقة طبيعية`,
    });
  }

  // Budget from memoryFacts (or grounded preferences.budget)
  const memBudget = extractMemoryFactValue(profile, 'budget') ?? (profile.preferences as any)?.budget;
  const formattedBudget = formatBudgetFact(memBudget);
  if (formattedBudget && intent !== 'declined' && intent !== 'post_purchase') {
    directives.push({
      type: 'budget',
      value: formattedBudget,
      priority: 'high',
      usageHint: `ميزانية العميل المعلنة حدود ${formattedBudget} — رشّح خيارات وبدائل متوافقة مع هذه الميزانية أولاً`,
    });
  }

  // Pain points from memoryFacts (or profile.painPoints)
  const memPainPoints = extractMemoryFactValue(profile, 'painPoints');
  const painList = Array.isArray(memPainPoints)
    ? memPainPoints
    : (Array.isArray(profile.painPoints) ? profile.painPoints : []);
  const safePainPoints = painList
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .slice(0, 3)
    .map(sanitizeForMission);
  if (safePainPoints.length > 0 && intent !== 'declined') {
    directives.push({
      type: 'pain_points',
      value: safePainPoints.join('، '),
      priority: 'high',
      usageHint: `نقاط اهتمام/قلق سابقة للعميل: ${safePainPoints.join('، ')} — طمئنه بمعالجتها بمعلومة موثقة`,
    });
  }

  // At-risk customer
  if (profile.customerTier === 'at_risk') {
    directives.push({
      type: 'tier',
      value: 'at_risk',
      priority: 'high',
      usageHint: 'رحب بحرارة زيادة: "وحشتنا!" واعرض شي جديد',
    });
  }

  return directives;
}

// ═══════════════════════════════════════════════════════════════
// Must Include / Avoid Rules
// ═══════════════════════════════════════════════════════════════

function buildRules(
  intent: CustomerIntent,
  ctaLevel: CTALevel,
  strategy: MissionBlock['primaryStrategy'],
  persona: SalesPersona,
  hesitation?: HesitationAnalysis,
  options?: {
    objection?: ObjectionAnalysis;
    objectionRound?: number;
    understanding?: ConversationUnderstanding | null;
    budgetDirective?: string;
  },
): { mustInclude: string[]; avoid: string[] } {
  const mustInclude: string[] = [];
  const avoid: string[] = [];

  if (intent === 'declined') return {
    mustInclude: ['احترم الرفض وأكد توقف البيع والمتابعة دون سؤال ضاغط'],
    avoid: ['لا تعرض خصماً أو رابط دفع أو بديلاً بعد الرفض', 'لا تنفذ طلباً أو حجزاً دون موافقة جديدة واضحة'],
  };
  if (intent === 'post_purchase') return {
    mustInclude: ['عالج مشكلة الطلب القائم بالرجوع إلى حالته المؤكدة'],
    avoid: ['لا تحول الشكوى إلى بيع إضافي', 'لا تدّع استرداداً أو تعويضاً دون نتيجة تنفيذ مؤكدة'],
  };

  // Global: Conversation Momentum Rule
  avoid.push('لا تفرض خطوة جديدة إذا اكتملت الإجابة؛ اجعل الخطوة التالية مرتبطة بحاجة العميل');
  avoid.push('ممنوع الرد بـ "نعم" أو "لا" فقط');
  avoid.push('لا تكرر أسئلة حُسمت أو تضغط بعد انتهاء حاجة العميل');

  // CTA-level specific
  switch (ctaLevel) {
    case 'open_question':
      mustInclude.push('أجب عن السؤال المباشر أولاً؛ اسأل سؤالاً واحداً مؤثراً إذا بقي احتياج مجهول');
      break;
    case 'curiosity':
      mustInclude.push('أجب عن التفصيل المطلوب بمصدر واضح؛ لا تحجب الإجابة لإثارة الفضول');
      avoid.push('لا تطرح أكثر من سؤال واحد');
      break;
    case 'reassurance':
      mustInclude.push('عالج سبب التردد بدليل موثق؛ عند غموض السبب اسأل عنه دون افتراض');
      avoid.push('لا تذكر تجربة عميل أو ضماناً دون مصدر معتمد');
      break;
    case 'value_framing':
      mustInclude.push('أجب عن السعر المطلوب أولاً ثم اربط القيمة باحتياج العميل');
      break;
    case 'direct_cta':
      mustInclude.push('سهّل خطوة الشراء/الحجز بوضوح');
      break;
    case 'upsell_natural':
      mustInclude.push('استأنف من حاجة العميل الحالية؛ لا تفترض أنه يريد شراءً إضافياً');
      break;
    case 'empathy':
      mustInclude.push('أظهر تعاطف حقيقي أولاً قبل أي حل');
      break;
  }

  // Strategy-specific
  if (strategy === 'social_proof') {
    mustInclude.push('استخدم تقييمات أو نتائج عملاء معتمدة فقط إن وجدت؛ وإلا وضح ميزة موثقة');
  }
  if (strategy === 'trust_building') {
    mustInclude.push('أجب عن سبب القلق بحقيقة موثقة؛ لا تذكر شهادة أو ضماناً غائباً عن المصادر');
  }
  if (strategy === 'value_comparison') {
    mustInclude.push('قارن القيمة المضافة — لا تذكر المنافسين بالاسم');
    avoid.push('لا تعرض خصم كأول حل — ابدأ بالقيمة');
  }

  // 3-Round Grounded Price Negotiation Ladder
  if (intent === 'objecting' && options?.objection?.type === 'price') {
    const round = Math.max(1, Math.min(3, options.objectionRound ?? 1));
    if (round === 1) {
      mustInclude.push('سلم التفاوض (الجولة 1 — تأطير القيمة والتشخيص): أبرز القيمة والمزايا الموثقة مقابل السعر، ثم اطرح سؤالاً تشخيصياً ذكياً يناسب نشاط المتجر لمعرفة الأولوية أو السقف المناسب');
    } else if (round === 2) {
      mustInclude.push(
        options.budgetDirective
          ? `سلم التفاوض (الجولة 2 — بديل الكتالوج): اقترح بديلاً أو باقة موثقة من الكتالوج أو العروض الفعالة تتوافق مع ميزانية العميل (${options.budgetDirective})`
          : 'سلم التفاوض (الجولة 2 — بديل الكتالوج): اقترح بديلاً أو باقة موثقة من الكتالوج أو العروض الفعالة بسعر أنسب لاحتياجه دون اختلاق أسعار',
      );
      avoid.push('لا تخترع خصماً في الجولة 2؛ التزم بالبدائل والعروض الموثقة');
    } else {
      mustInclude.push(
        persona === 'premium_consultative'
          ? 'سلم التفاوض (الجولة 3 — تثبيت القيمة): التزم بسياسة عدم الخصم التلقائي وركّز على البديل الأنسب أو المزايا الموثقة'
          : 'سلم التفاوض (الجولة 3 — تنازل مشروط موثق): اعرض خصماً فقط إذا وُجد كود خصم حقيقي موثق أو سمحت سياسة التاجر بذلك، مع توضيح الشروط؛ ممنوع اختلاق خصم غير موجود',
      );
    }
  }

  // Semantic understanding needs & unresolved questions
  if (options?.understanding?.unresolvedQuestions?.length) {
    const qs = options.understanding.unresolvedQuestions.slice(0, 3).map(sanitizeForMission).filter(Boolean);
    if (qs.length) mustInclude.push(`أجب أولاً عن الأسئلة غير المحسومة: ${qs.join(' | ')}`);
  }
  if (options?.understanding?.needs?.length) {
    const needs = options.understanding.needs.slice(0, 4).map(sanitizeForMission).filter(Boolean);
    if (needs.length) mustInclude.push(`اربط التوصية باحتياجات العميل المحددة: ${needs.join('، ')}`);
  }

  // Persona-specific
  if (persona === 'premium_consultative') {
    avoid.push('لا تجعل الخصم الحل الافتراضي؛ السؤال عن خصم يُجاب من السياسة المعتمدة');
    avoid.push('لا تحجب السعر إذا سأل عنه العميل مباشرة');
  }
  if (persona === 'fast_closer') {
    mustInclude.push('كن مباشراً وواضحاً؛ اختر خطوة واحدة إذا احتاجها الاتفاق دون استعجال');
  }

  // Hesitation-specific
  if (hesitation?.intensity === 'low' && hesitation.type === 'busy') {
    avoid.push('لا تضغط — العميل مشغول وسيعود');
    mustInclude.push('احترم وقته وقل "بانتظارك"');
  }

  return { mustInclude, avoid };
}

// ═══════════════════════════════════════════════════════════════
// Timing Context
// ═══════════════════════════════════════════════════════════════

function getTimingContext(merchantId?: number): string | undefined {
  const now = new Date();
  const hour = now.getHours();
  const day = now.getDay(); // 0=Sun, 5=Fri, 6=Sat
  const dateOfMonth = now.getDate();

  // Check Conductor golden hours (data-driven)
  if (merchantId && isGoldenHour(merchantId)) return 'conductor_golden_hour';

  if (hour >= 22 || hour < 7) return 'late_night';
  if (day === 5 && hour < 14) return 'friday_morning';
  if (day === 5 && hour >= 16) return 'friday_golden_hour';
  if (dateOfMonth <= 5) return 'post_salary';
  if (dateOfMonth >= 25) return 'end_of_month';
  return undefined;
}

// ═══════════════════════════════════════════════════════════════
// Next Goal
// ═══════════════════════════════════════════════════════════════

function determineNextGoal(intent: CustomerIntent): string {
  switch (intent) {
    case 'declined':      return 'احترام الرفض وإيقاف البيع والمتابعة';
    case 'browsing':      return 'browsing → inquiring';
    case 'inquiring':     return 'inquiring → comparing أو ready_to_buy';
    case 'comparing':     return 'comparing → ready_to_buy';
    case 'hesitating':    return 'hesitating → ready_to_buy';
    case 'objecting':     return 'objecting → hesitating أو ready_to_buy';
    case 'ready_to_buy':  return 'تثبيت تفاصيل الاتفاق وتنفيذه بعد الموافقة';
    case 'returning':     return 'returning → inquiring أو ready_to_buy';
    case 'post_purchase': return 'حل استفسار أو مشكلة الطلب القائم';
    default:              return 'اكتشاف الاحتياج';
  }
}

/**
 * Plan the next 2 moves after this response.
 * Gives GPT awareness of the sales funnel trajectory.
 * Pure logic — zero cost.
 */
function planNextTwoMoves(intent: CustomerIntent, objection?: ObjectionAnalysis, objectionRound = 1): string[] {
  switch (intent) {
    case 'declined':
    case 'post_purchase':
      return [];
    case 'browsing':
      return [
        'الرسالة الجاية: اسأل سؤالاً استكشافياً ذكياً يناسب نشاط المتجر لفهم هدف العميل وميزانيته أو استخدامه',
        'بعدها: اقترح المنتج المناسب مع سعره',
      ];
    case 'inquiring':
      return [
        'الرسالة الجاية: إذا سأل عن السعر — اذكره بثقة مع القيمة',
        'بعدها: وضّح الخطوة المناسبة لما اختاره؛ لا تفترض وجود حجز مبدئي',
      ];
    case 'comparing':
      return [
        'الرسالة الجاية: أبرز ميزتنا التنافسية الأقوى',
        'بعدها: اسأل "أي الخيارين يناسبك أكثر؟" (alternative/soft close)',
      ];
    case 'hesitating':
      return [
        'الرسالة الجاية: عالج سبب التردد بمعلومة معتمدة',
        'بعدها: اقترح توضيحاً أو مقارنة تناسب ما لم يحسمه العميل',
      ];
    case 'objecting':
      if (objection?.type === 'price') {
        if (objectionRound >= 3) {
          return [
            'الجولة 3: تحقق من وجود خصم معتمد أو سياسة تنازل سارية، وإلا ثبّت أنسب بديل موثق للميزانية',
            'بعدها: إن وافق العميل على الخيار المناسب، انتقل لتأكيد تفاصيل الطلب',
          ];
        }
        if (objectionRound === 2) {
          return [
            'الجولة 2: اعرض بديلاً أو باقة موثقة من الكتالوج تناسب الميزانية أو عرضاً فعالاً',
            'بعدها: إن استمر عائق السعر وكانت السياسة تسمح، افحص استحقاق خصم موثق فقط',
          ];
        }
        return [
          'الجولة 1: أبرز القيمة مقابل السعر مع سؤال تشخيصي ذكي يحدد الميزانية أو الأولوية',
          'بعدها: اعرض بديلاً موثقاً يناسب الميزانية إذا رغب؛ لا تختلق خصماً',
        ];
      }
      return [
        'الرسالة الجاية: عالج سبب الاعتراض بدليل معتمد، ولا تفترض ضماناً',
        'بعدها: تحقق مما بقي غير واضح؛ الإغلاق ينتظر قراراً واضحاً واتفاقاً صالحاً',
      ];
    case 'ready_to_buy':
      return [
        'الرسالة الجاية: ثبت الكميات والخيارات والسعر والموافقة قبل التنفيذ',
        'بعدها: أبلغ نتيجة التنفيذ الفعلية والخطوة المتبقية إن وجدت',
      ];
    case 'returning':
      return [
        'الرسالة الجاية: اسأل عن تجربته مع المنتج السابق',
        'بعدها: اقترح منتج مكمل أو ترقية',
      ];
    default:
      return [
        'الرسالة الجاية: اكتشف احتياجه',
        'بعدها: اقترح الحل المناسب',
      ];
  }
}

// ═══════════════════════════════════════════════════════════════
// Public API — Build Mission Block
// ═══════════════════════════════════════════════════════════════

/**
 * Build a Mission Block for the current message (FAST PATH — no API call).
 * Called for every message. Pure logic, zero cost.
 */
export function buildMissionBlock(params: {
  message: string;
  intent: CustomerIntent;
  lastSentiment?: string;
  customerProfile: CustomerProfile | null;
  salesPersona?: SalesPersona;
  merchantId?: number;
  closingHint?: ClosingDirective;
  lastAssistantMessage?: string;
  understanding?: ConversationUnderstanding | null;
  objectionRound?: number;
}): MissionBlock {
  const { message, lastSentiment, customerProfile, salesPersona, merchantId, understanding } = params;
  const goal = decideSalesTurnGoal({ intent: params.intent, customerMessage: message, lastAssistantMessage: params.lastAssistantMessage });
  const intent = goal === 'respect_decline' ? 'declined' : goal === 'explain_requested_information' ? 'inquiring' : params.intent;
  const persona = salesPersona || 'balanced';
  const round = Math.max(1, Math.min(3, params.objectionRound ?? 1));

  // Analyze hesitation/objection semantically first, with heuristic intensity fallback
  const semanticObjection = mapUnderstandingObjection(understanding?.objection);
  let hesitation = intent === 'hesitating' ? analyzeHesitation(message) : undefined;
  if (hesitation && semanticObjection === 'trust' && hesitation.type !== 'trust') {
    hesitation = { ...hesitation, type: 'trust' };
  }
  const objection: ObjectionAnalysis | undefined = intent === 'objecting'
    ? (semanticObjection
      ? { type: semanticObjection, intensity: analyzeObjection(message).intensity }
      : analyzeObjection(message))
    : undefined;

  // Memory directives
  const memoryDirectives = buildMemoryDirectives(customerProfile, intent);
  const budgetDirective = memoryDirectives.find(d => d.type === 'budget')?.value;

  // Select strategy and CTA (Conductor-aware + 3-Round Ladder)
  const ctaLevel = selectCTALevel(intent, lastSentiment);
  const primaryStrategy = selectStrategy(intent, objection, hesitation, persona, merchantId, round);

  // Build rules
  const { mustInclude, avoid } = buildRules(intent, ctaLevel, primaryStrategy, persona, hesitation, {
    objection,
    objectionRound: objection?.type === 'price' ? round : undefined,
    understanding,
    budgetDirective,
  });

  return {
    customerState: intent,
    hesitation,
    objection,
    objectionRound: objection?.type === 'price' ? round : undefined,
    primaryStrategy,
    ctaLevel,
    salesPersona: persona,
    mustInclude,
    avoid,
    nextGoal: determineNextGoal(intent),
    nextTwoMoves: planNextTwoMoves(intent, objection, round),
    memoryDirectives,
    timingContext: intent === 'declined' || intent === 'post_purchase' ? undefined : getTimingContext(merchantId),
    closingHint: intent === 'declined' || intent === 'post_purchase' || goal === 'explain_requested_information' ? undefined : params.closingHint,
  };
}

// ═══════════════════════════════════════════════════════════════
// Convert Mission Block → Prompt Header
// ═══════════════════════════════════════════════════════════════

const STATE_LABELS: Record<string, string> = {
  declined: 'رفض البيع أو طلب إيقافه',
  browsing: 'يتصفح',
  inquiring: 'يسأل عن منتج',
  comparing: 'يقارن خيارات',
  hesitating: 'متردد',
  objecting: 'يعترض',
  ready_to_buy: 'جاهز للشراء',
  returning: 'عميل عائد',
  post_purchase: 'بعد الشراء',
  unknown: 'غير واضح',
};

const STRATEGY_LABELS: Record<string, string> = {
  warm_welcome: 'ترحيب دافي + اكتشاف احتياج',
  need_discovery: 'اكتشاف احتياج بأسئلة ذكية',
  value_first: 'إجابة مباشرة وقيمة مرتبطة بالاحتياج',
  trust_building: 'بناء ثقة بمعلومات معتمدة',
  social_proof: 'دليل اجتماعي معتمد إن توفر',
  value_comparison: 'مقارنة القيمة المضافة',
  friction_removal: 'إزالة العوائق والتردد',
  smooth_closing: 'إتمام البيع بسلاسة',
  proactive_discount: 'عرض خصم كمكافأة',
  cart_recovery: 'استرداد سلة متروكة',
  empathy_resolve: 'تعاطف وحل المشكلة',
  cross_sell: 'اقتراح منتج مكمل',
  smart_upsell: 'ترقية للمنتج الأعلى',
  none: 'محادثة طبيعية',
};

/**
 * Convert Mission Block to a prompt header string.
 * This is placed at the TOP of the system prompt, before all context.
 */
export function missionToPrompt(mission: MissionBlock): string {
  const parts: string[] = [];

  parts.push(`## 🎯 مهمتك في هذا الرد:`);
  parts.push(`- حالة العميل: **${STATE_LABELS[mission.customerState] || mission.customerState}**`);

  if (mission.hesitation) {
    const intensityLabel = mission.hesitation.intensity === 'high' ? 'شديد' : mission.hesitation.intensity === 'medium' ? 'متوسط' : 'خفيف';
    parts.push(`- نوع التردد: ${mission.hesitation.type} (${intensityLabel})`);
    if (mission.hesitation.recommendedAction === 'wait_and_followup') {
      parts.push(`- ⚠️ العميل غالباً مشغول — لا تضغط`);
    }
  }

  if (mission.objection) {
    const intensityLabel = mission.objection.intensity === 'high' ? 'شديد' : mission.objection.intensity === 'medium' ? 'متوسط' : 'خفيف';
    const roundLabel = mission.objectionRound ? ` — جولة التفاوض ${mission.objectionRound}/3` : '';
    parts.push(`- نوع الاعتراض: ${mission.objection.type} (${intensityLabel})${roundLabel}`);
  }

  parts.push(`- الاستراتيجية: **${STRATEGY_LABELS[mission.primaryStrategy] || mission.primaryStrategy}**`);
  parts.push(`- الهدف: ${mission.nextGoal}`);

  if (mission.timingContext) {
    const timingLabels: Record<string, string> = {
      late_night: 'وقت متأخر — رد خفيف وقصير',
      friday_morning: 'جمعة صباح — لا تضغط',
      friday_golden_hour: 'جمعة بعد العصر — وقت ذهبي',
      post_salary: 'بداية الشهر؛ لا تستنتج ميزانية العميل من التاريخ',
      end_of_month: 'نهاية الشهر — ركز على القيمة',
      conductor_golden_hour: 'وقت تفاعل معتاد؛ لا يغير الموافقة ولا يبرر الندرة أو الضغط',
    };
    parts.push(`- التوقيت: ${timingLabels[mission.timingContext] || mission.timingContext}`);
  }

  // Memory directives
  if (mission.memoryDirectives.length > 0) {
    parts.push(`\n### ذاكرة العميل:`);
    for (const mem of mission.memoryDirectives) {
      parts.push(`- ${mem.usageHint}`);
    }
  }

  // Must include
  if (mission.mustInclude.length > 0) {
    parts.push(`\n### مطلوب في الرد:`);
    for (const item of mission.mustInclude) {
      parts.push(`- ✅ ${item}`);
    }
  }

  // Avoid
  if (mission.avoid.length > 0) {
    parts.push(`\n### ممنوع:`);
    for (const item of mission.avoid) {
      parts.push(`- ⛔ ${item}`);
    }
  }

  parts.push(''); // Empty line before context

  // Closing hint (from Closing Engine)
  if (mission.closingHint && mission.closingHint.mode !== 'none' && mission.closingHint.prompt) {
    parts.push(mission.closingHint.prompt);
    if (mission.closingHint.suggestedCTA) {
      parts.push(`- 💡 CTA مقترح: "${mission.closingHint.suggestedCTA}"`);
    }
  }

  // Multi-turn planning — next 2 moves
  if (mission.nextTwoMoves && mission.nextTwoMoves.length > 0) {
    parts.push(`\n### 🗺️ خطة المحادثة (الخطوتين الجايتين):`);
    for (const move of mission.nextTwoMoves) {
      parts.push(`- ${move}`);
    }
    parts.push(`- ⚠️ هذه الخطة توجيهية — تكيّف حسب رد العميل`);
  }

  return parts.join('\n');
}
