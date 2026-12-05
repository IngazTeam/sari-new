import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  llm: vi.fn(),
  poolExecute: vi.fn(),
  getPool: vi.fn(),
  products: vi.fn(),
  orders: vi.fn(),
  carts: vi.fn(),
  discounts: vi.fn(),
}));

vi.mock('./openai', () => ({ callGPT4: mocks.llm }));
vi.mock('../db/connection', () => ({ getPool: mocks.getPool }));
vi.mock('../db', () => ({
  getPool: mocks.getPool,
  getProductsByMerchantId: mocks.products,
  getOrdersByCustomerPhone: mocks.orders,
  getAbandonedCartsByMerchantId: mocks.carts,
  getDiscountCodesByMerchantId: mocks.discounts,
}));
vi.mock('../loyalty/sales-evidence', () => ({
  loadLoyaltySalesEvidence: async () => ({ loyaltyPoints: 0, loyaltyTier: null, availableRewards: [] }),
}));
vi.mock('./promotion-evidence-source', () => ({
  loadSalesPromotionEvidence: async () => [],
}));

import { buildMissionBlock, mapUnderstandingObjection, missionToPrompt } from './strategist';
import { selectPersuasion, type SalesArsenal } from './sales-arsenal';
import { loadLightweightArsenal } from './lightweight-arsenal';
import { buildClosingDirective } from './closing-engine';
import {
  agentCandidates,
  contextualAgentPrompt,
  type ContextualAgent,
} from './contextual-agent-routing';
import { buildSystemPrompt } from './sari-personality';
import { fastPreCheck, validateResponse } from './response-validator';
import { critiqueResponse } from './response-critic';
import { reviewSalesResponse } from './review-sales-response';
import {
  automaticFollowupMessage,
  composePersonalizedFollowupText,
  FOLLOWUP_TOUCH_DELAYS_HOURS,
} from './automatic-followup-context';
import { resolveFollowupTouchStep } from './proactive-followup';
import { buildCulturalPrompt, buildInitialCulturalProfile, detectDialect } from './cultural-engine';
import { isRound3PriceConcessionEligible } from './auto-discount';
import { hasDiscountQualificationProof } from './sales-offer-evidence';
import {
  getBestStrategy,
  getWinningPhrases,
  queryVerifiedBestStrategy,
  queryVerifiedWinningPhrases,
} from './sales-conductor';
import { loadApprovedSalesStylePolicy } from './sales-turn-policy';
import type { ConversationUnderstanding } from './conversation-understanding-context';
import type { CustomerProfile } from '../db/customer-intelligence';

const baseUnderstanding = (
  overrides: Partial<ConversationUnderstanding> = {},
): ConversationUnderstanding => ({
  version: 1,
  intent: 'objecting',
  goal: 'understand_objection',
  action: 'respond',
  confidence: 0.95,
  conditional: false,
  ambiguous: false,
  targetQuoteId: null,
  targetProvider: 'none',
  productIds: [101],
  sessionIndex: null,
  requestKind: 'ordinary',
  sentiment: 'neutral',
  topicChanged: false,
  objection: 'none',
  needs: [],
  unresolvedQuestions: [],
  summary: 'تحليل سياقي.',
  nextStep: 'address_objection',
  evidence: [{ messageId: 10, excerpt: 'الميزانية محدودة' }],
  ...overrides,
});

const baseProfile = (overrides: Partial<CustomerProfile> = {}): CustomerProfile => ({
  merchantId: 1,
  customerPhone: '966500000001',
  displayName: null,
  nickname: null,
  childName: null,
  preferences: {},
  painPoints: [],
  purchaseHistory: [],
  totalSpent: 0,
  totalConversations: 2,
  sentimentAvg: 'neutral',
  customerTier: 'new',
  lastObjection: null,
  lastSeenAt: new Date(),
  createdAt: new Date(),
  ...overrides,
});

const baseArsenal = (overrides: Partial<SalesArsenal> = {}): SalesArsenal => ({
  activePromotions: [],
  activeDiscounts: [],
  loyaltyPoints: 0,
  loyaltyTier: null,
  availableRewards: [],
  abandonedCart: null,
  bestSellers: [],
  totalProducts: 0,
  crossSellSuggestions: [],
  upcomingBookings: [],
  availableServices: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.llm.mockReset();
  mocks.getPool.mockResolvedValue({ execute: mocks.poolExecute });
  mocks.poolExecute.mockResolvedValue([[]]);
  mocks.products.mockResolvedValue([]);
  mocks.orders.mockResolvedValue([]);
  mocks.carts.mockResolvedValue([]);
  mocks.discounts.mockResolvedValue([]);
});

describe('Phase 3B — 10/10 Multi-Persona, Negotiation, Critic/Validator, Follow-Up & Conductor', () => {
  // 1. Semantic objection mapping
  it('1. maps all semantic understanding objections accurately in Strategist', () => {
    expect(mapUnderstandingObjection('price')).toBe('price');
    expect(mapUnderstandingObjection('value')).toBe('competitor');
    expect(mapUnderstandingObjection('trust')).toBe('trust');
    expect(mapUnderstandingObjection('timing')).toBe('delay');
    expect(mapUnderstandingObjection('fit')).toBe('need');
    expect(mapUnderstandingObjection('decision_maker')).toBe('friction');
    expect(mapUnderstandingObjection('none')).toBeNull();

    const mission = buildMissionBlock({
      message: 'محتاج أشاور المدير أول',
      intent: 'objecting',
      customerProfile: null,
      understanding: baseUnderstanding({
        objection: 'decision_maker',
        needs: ['تدريب فريق المبيعات'],
        unresolvedQuestions: ['هل تتوفر شهادة معتمدة؟'],
      }),
    });

    expect(mission.objection?.type).toBe('friction');
    expect(mission.primaryStrategy).toBe('friction_removal');
    expect(mission.mustInclude.some(r => r.includes('تدريب فريق المبيعات'))).toBe(true);
    expect(mission.mustInclude.some(r => r.includes('هل تتوفر شهادة معتمدة؟'))).toBe(true);
  });

  // 2. 3-Round price negotiation ladder
  it('2. executes the 3-round grounded price negotiation ladder without inventing discounts', () => {
    const profileWithBudget = baseProfile({
      memoryFacts: [
        {
          field: 'budget',
          value: { amountMinor: 35000, currency: 'SAR' },
          kind: 'explicit',
          sourceMessageId: 5,
          conversationId: 1,
          observedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          revision: 1,
        },
      ],
    });

    const round1 = buildMissionBlock({
      message: 'السعر شوي عالي',
      intent: 'objecting',
      customerProfile: profileWithBudget,
      understanding: baseUnderstanding({ objection: 'price' }),
      objectionRound: 1,
    });
    expect(round1.primaryStrategy).toBe('value_comparison');
    expect(round1.mustInclude.some(m => m.includes('الجولة 1'))).toBe(true);

    const round2 = buildMissionBlock({
      message: 'ما زال فوق ميزانيتي',
      intent: 'objecting',
      customerProfile: profileWithBudget,
      understanding: baseUnderstanding({ objection: 'price' }),
      objectionRound: 2,
    });
    expect(round2.primaryStrategy).toBe('value_comparison');
    expect(round2.mustInclude.some(m => m.includes('الجولة 2') && m.includes('350 SAR'))).toBe(true);

    const round3 = buildMissionBlock({
      message: 'بصراحة ما أقدر على هالسعر',
      intent: 'objecting',
      customerProfile: profileWithBudget,
      understanding: baseUnderstanding({ objection: 'price' }),
      objectionRound: 3,
    });
    expect(round3.primaryStrategy).toBe('proactive_discount');
    expect(round3.mustInclude.some(m => m.includes('الجولة 3') && m.includes('ممنوع اختلاق خصم'))).toBe(true);

    const premiumRound3 = buildMissionBlock({
      message: 'بصراحة ما أقدر على هالسعر',
      intent: 'objecting',
      customerProfile: profileWithBudget,
      salesPersona: 'premium_consultative',
      understanding: baseUnderstanding({ objection: 'price' }),
      objectionRound: 3,
    });
    expect(premiumRound3.primaryStrategy).toBe('value_comparison');

    const browsingMission = buildMissionBlock({
      message: 'السلام عليكم',
      intent: 'browsing',
      customerProfile: null,
    });
    expect(browsingMission.nextTwoMoves.join(' ')).not.toContain('إيش تبي بالضبط؟');

    // Auto-discount Round-3 qualification proof (preserves Round 1 refusal of plain 'غالي')
    expect(hasDiscountQualificationProof('غالي')).toBe(false);
    expect(hasDiscountQualificationProof('غالي', { objection: 'price', objectionRound: 3 })).toBe(true);
    expect(
      isRound3PriceConcessionEligible({
        message: 'السعر مرتفع شوي',
        objection: 'price',
        objectionRound: 3,
        autoDiscountEnabled: true,
      }),
    ).toBe(true);
    expect(
      isRound3PriceConcessionEligible({
        message: 'بدون خصم لو سمحت',
        objection: 'price',
        objectionRound: 3,
        autoDiscountEnabled: true,
      }),
    ).toBe(false);
  });

  // 3. Memory-driven personalization from memoryFacts
  it('3. reads preferredName, budget, and painPoints from memoryFacts in Strategist', () => {
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const profile = baseProfile({
      nickname: null,
      memoryFacts: [
        { field: 'preferredName', value: 'نورة', kind: 'explicit', sourceMessageId: 1, conversationId: 1, observedAt: nowIso, expiresAt: futureIso, revision: 1 },
        { field: 'budget', value: { amountMinor: 50000, currency: 'SAR' }, kind: 'explicit', sourceMessageId: 2, conversationId: 1, observedAt: nowIso, expiresAt: futureIso, revision: 1 },
        { field: 'painPoints', value: ['تأخر الشحن سابقاً'], kind: 'inferred', sourceMessageId: 3, conversationId: 1, observedAt: nowIso, expiresAt: futureIso, revision: 1 },
      ],
    });

    const mission = buildMissionBlock({
      message: 'وش ترشحون لي؟',
      intent: 'inquiring',
      customerProfile: profile,
    });
    const prompt = missionToPrompt(mission);

    expect(prompt).toContain('نورة');
    expect(prompt).toContain('500 SAR');
    expect(prompt).toContain('تأخر الشحن سابقاً');
  });

  // 4. State-driven persuasion + lightweight arsenal population
  it('4. activates persuasion strategies from customer state without literal keywords and populates lightweight arsenal', async () => {
    const cartArsenal = baseArsenal({
      abandonedCart: {
        id: 5,
        merchantId: 1,
        checkedAt: new Date().toISOString(),
        recordedAt: new Date(Date.now() - 60_000).toISOString(),
        items: [{ productId: 10, name: 'ساعة ذكية', quantity: 1 }],
        itemCount: 1,
        recordedTotal: 300,
        currency: null,
        amountUnit: 'source_unspecified',
        availability: 'not_verified',
        orderStatus: 'not_verified',
      },
    });
    expect(
      selectPersuasion(baseProfile(), cartArsenal, 'inquiring', 'neutral', [], {
        customerMessage: 'أهلاً، رجعت أكمل كلامنا',
      }).strategy,
    ).toBe('cart_recovery');

    const vipArsenal = baseArsenal({
      loyaltyPoints: 350,
      loyaltyTier: { name: 'الماسي', icon: '💎', discount: 10 },
    });
    expect(
      selectPersuasion(baseProfile({ customerTier: 'vip' }), vipArsenal, 'inquiring', 'neutral', [], {
        customerMessage: 'وش الجديد عندكم؟',
      }).strategy,
    ).toBe('loyalty_reward');

    const returningCrossSellArsenal = baseArsenal({
      crossSellSuggestions: [{ productName: 'حامل شحن لاسلكي', reason: 'مكمل من نفس الفئة' }],
    });
    expect(
      selectPersuasion(
        baseProfile({ customerTier: 'returning', purchaseHistory: ['سماعة برو'] }),
        returningCrossSellArsenal,
        'returning',
        'neutral',
        [],
        { customerMessage: 'هلا فيك' },
      ).strategy,
    ).toBe('cross_sell');

    const socialProofArsenal = baseArsenal({
      verifiedSocialProof: { verifiedOrdersCount: 420, averageRating: 4.9, totalReviews: 120 },
    });
    const socialPlan = selectPersuasion(baseProfile(), socialProofArsenal, 'hesitating', 'neutral', [], {
      customerMessage: 'أفكر بالموضوع شوي',
    });
    expect(socialPlan.strategy).toBe('social_proof');
    expect(socialPlan.prompt).toContain('420');
    expect(socialPlan.prompt).toContain('4.9');

    // loadLightweightArsenal populates bestSellers (top 3) + crossSellSuggestions safely
    mocks.products.mockResolvedValue([
      { id: 1, name: 'باقة الأساس', category: 'courses', price: 10000, priceUnit: 'minor', isActive: 1, trackInventory: 0 },
      { id: 2, name: 'باقة الاحتراف', category: 'courses', price: 20000, priceUnit: 'minor', isActive: 1, trackInventory: 0 },
      { id: 3, name: 'باقة التميز', category: 'courses', price: 30000, priceUnit: 'minor', isActive: 1, trackInventory: 0 },
      { id: 4, name: 'باقة النخبة', category: 'courses', price: 40000, priceUnit: 'minor', isActive: 1, trackInventory: 0 },
    ]);
    mocks.orders.mockResolvedValue([{ items: JSON.stringify([{ name: 'باقة الأساس' }]) }]);
    const light = await loadLightweightArsenal(1, '966500000001');
    expect(light.bestSellers).toHaveLength(3);
    expect(light.crossSellSuggestions.length).toBeGreaterThan(0);
  });

  // 5. Closing engine: alternative_close, trial_close, and Saudi prepayment vs COD steering
  it('5. produces alternative_close, trial_close, and electronic prepayment vs COD steering in direct_close', () => {
    const session = { messageCount: 4, customerIntent: 'comparing', persuasionUsed: [] } as any;

    const alt = buildClosingDirective({
      message: 'أيهم أفضل لي بين الخيارين؟',
      intent: 'comparing',
      previousMessages: [],
      session,
      customerProfile: null,
      hasAbandonedCart: false,
      isGoldenHour: false,
      understanding: baseUnderstanding({
        intent: 'comparing',
        goal: 'compare_suitable_options',
        nextStep: 'compare',
        productIds: [11, 22],
      }),
    });
    expect(alt.mode).toBe('alternative_close');

    const trial = buildClosingDirective({
      message: 'جميل، تفاصيل الباقة الذهبية واضحة',
      intent: 'inquiring',
      previousMessages: [],
      session,
      customerProfile: null,
      hasAbandonedCart: false,
      isGoldenHour: false,
      understanding: baseUnderstanding({
        intent: 'inquiring',
        goal: 'answer_then_qualify',
        nextStep: 'review_offer',
        productIds: [11],
        unresolvedQuestions: [],
      }),
    });
    expect(trial.mode).toBe('trial_close');

    const direct = buildClosingDirective({
      message: 'خلاص أبي أطلب الباقة الذهبية',
      intent: 'ready_to_buy',
      previousMessages: [],
      session,
      customerProfile: null,
      hasAbandonedCart: false,
      isGoldenHour: false,
    });
    expect(direct.mode).toBe('direct_close');
    expect(direct.prompt).toContain('فاتورته أو إعدادات التاجر');
    expect(direct.prompt).toContain('إذا نصّت عليها سياسة التاجر');
    expect(direct.prompt).not.toMatch(/يضمن تأكيداً فورياً|Apple Pay|COD/);
  });

  // 6. Warm multi-persona handoff & candidate stageAffinity hints
  it('6. builds warm multi-persona handoff prompt, exposes closer/support hints, and suppresses conflicting no-name rule', () => {
    const closer: ContextualAgent = {
      id: 2,
      name: 'فيصل',
      role: 'أخصائي إغلاق الصفقات',
      department: 'المبيعات',
      personalityPrompt: 'عالج اعتراضات السعر وأتمم الطلب.',
      tone: 'persuasive',
      triggerIntents: '["objecting","ready_to_buy"]',
      isActive: 1,
      isDefault: 0,
      sortOrder: 2,
      shiftStart: null,
      shiftEnd: null,
    };
    const support: ContextualAgent = {
      id: 3,
      name: 'سارة',
      role: 'أخصائية دعم ما بعد البيع',
      department: 'خدمة العملاء',
      personalityPrompt: 'تابعي الطلبات والشحن بلطف.',
      tone: 'empathetic',
      triggerIntents: '["post_purchase"]',
      isActive: 1,
      isDefault: 0,
      sortOrder: 3,
      shiftStart: null,
      shiftEnd: null,
    };

    const candidates = agentCandidates([closer, support]);
    expect(candidates[0].expertise).toContain('tone=persuasive');
    expect(candidates[0].expertise).toContain('stageAffinity=objecting,ready_to_buy');
    expect(candidates[1].expertise).toContain('tone=empathetic');
    expect(candidates[1].expertise).toContain('stageAffinity=post_purchase');

    const handoffPrompt = contextualAgentPrompt(closer, 'أكاديمية النخبة', {
      id: 1,
      name: 'نورة',
      role: 'مستشارة استقبال',
    });
    expect(handoffPrompt).toContain('نورة');
    expect(handoffPrompt).toContain('فيصل');
    expect(handoffPrompt).toContain('persuasive');
    expect(handoffPrompt).not.toContain('تم تحويله');

    const promptWithAgent = buildSystemPrompt({}, { hasVirtualAgent: true });
    expect(promptWithAgent).not.toContain('لا تقل اسمك الحقيقي أبداً');
  });

  // 7. response-validator.ts duration/quantity false-positive fix + narrowed greeting bypass
  it('7. avoids false-positive missing_price on duration/quantity questions and narrows greeting bypass', async () => {
    for (const q of [
      'كم يوم الدورة؟',
      'كم ساعة التدريب؟',
      'كم مدة الشحن؟',
      'كم مقعد متبقي؟',
      'كم عدد الجلسات؟',
      'كم شهر الاشتراك؟',
      'كم أسبوع الدراسة؟',
    ]) {
      const violations = fastPreCheck('الدورة حضورية وبنظام مكثف ومجدول طوال الأسبوع.', q);
      expect(violations.some(v => v.rule === 'missing_price')).toBe(false);
    }

    const realPriceViolations = fastPreCheck(
      'الدورة ممتازة جداً ومعتمدة ولها حضور كبير.',
      'كم السعر لو سمحت؟',
    );
    expect(realPriceViolations.some(v => v.rule === 'missing_price')).toBe(true);

    // Long response starting with greeting (>= 35 chars) must NOT bypass deep check
    mocks.llm
      .mockResolvedValueOnce(
        JSON.stringify({
          violations: [{ rule: 'unanswered_question', severity: 'critical', description: 'لم يجب على السؤال' }],
        }),
      )
      .mockResolvedValueOnce('أهلاً بك، الدورة تبدأ الأسبوع القادم وتشمل شهادة معتمدة.');

    const res = await validateResponse({
      response: 'أهلاً وسهلاً بك في متجرنا المميز، يسعدنا تواصلك معنا دائماً.',
      customerMessage: 'متى تبدأ الدورة وهل يوجد شهادة؟',
      intent: 'inquiring',
      productNames: ['دورة القيادة (600 ر.س)'],
    });
    expect(res.passed).toBe(false);
    expect(mocks.llm).toHaveBeenCalledTimes(2);
  });

  // 8. response-critic.ts 9-point rubric & < 5 rewrite threshold
  it('8. enforces 9-point critic schema and rewrites responses scoring below 5', async () => {
    mocks.llm.mockResolvedValueOnce(
      JSON.stringify({
        passed: false,
        failures: ['9: تجاهل سبب التردد ولم يقدّم خطوة تالية'],
        suggestions: 'عالج الاعتراض ثم اقترح مراجعة الباقة الأنسب',
        score: 4,
      }),
    );

    const critique = await critiqueResponse({
      response: 'هذا سعرنا الموحد للجميع حالياً في المتجر.',
      customerMessage: 'أحس السعر غالي شوي بصراحة',
      conversationHistory: [],
      merchantId: 1,
    });
    expect(critique.assessed).toBe(true);
    expect(critique.score).toBe(4);

    // Score 4 (< 5) triggers rewrite in reviewSalesResponse
    mocks.llm
      .mockResolvedValueOnce(
        JSON.stringify({
          passed: false,
          failures: ['9: تجاهل سبب التردد'],
          suggestions: 'أجب مع معالجة الاعتراض',
          score: 4,
        }),
      )
      .mockResolvedValueOnce('السعر 500 ريال يشمل الدعم الكامل والشهادة، تبي نراجع الخيار الأنسب لميزانيتك؟')
      .mockResolvedValueOnce(JSON.stringify({ violations: [] }));

    const reviewed = await reviewSalesResponse({
      merchantId: 1,
      response: 'سعرنا ثابت حالياً ولا يوجد أي تغيير.',
      customerMessage: 'أحس السعر غالي شوي',
      intent: 'objecting',
      conversationHistory: [],
      productNames: ['الباقة الشاملة (500 ر.س)'],
    });
    expect(reviewed).toContain('الشهادة');
  });

  // 9. Multi-touch contextual follow-up personalization (4h / 24h / 72h)
  it('9. composes personalized Saudi follow-up touches for 4h, 24h, and 72h with opt-out preserved', () => {
    expect(FOLLOWUP_TOUCH_DELAYS_HOURS).toEqual([4, 24, 72]);
    expect(resolveFollowupTouchStep(4)).toBe(1);
    expect(resolveFollowupTouchStep(24)).toBe(2);
    expect(resolveFollowupTouchStep(72)).toBe(3);

    const touch1 = composePersonalizedFollowupText({
      purpose: 'price',
      preferredName: 'خالد',
      productName: 'دورة ACLS',
      unresolvedQuestion: 'هل السعر يشمل الشهادة؟',
      sequenceStep: 1,
    });
    const touch2 = composePersonalizedFollowupText({
      purpose: 'comparison',
      preferredName: 'خالد',
      productName: 'دورة ACLS',
      sequenceStep: 2,
    });
    const touch3 = composePersonalizedFollowupText({
      purpose: 'consideration',
      preferredName: 'خالد',
      productName: 'دورة ACLS',
      sequenceStep: 3,
    });

    for (const msg of [touch1, touch2, touch3]) {
      expect(msg).toContain('خالد');
      expect(msg).toContain('دورة ACLS');
      expect(msg).toContain('إلغاء الاشتراك');
    }
    expect(touch1).toContain('هل السعر يشمل الشهادة؟');
    expect(touch3).toContain('متابعة أخيرة');
    expect(automaticFollowupMessage('price')).toContain('إلغاء الاشتراك');
  });

  // 10. Maghrebi dialect in cultural-engine.ts + Conductor & Policy fail-safe checks
  it('10. supports Maghrebi dialect in cultural-engine and fails safely in Conductor & Turn Policy', async () => {
    const detected = detectDialect('السلام خويا، بغيت نعرف واش هاد العرض زوين بزاف ديال التدريب؟');
    expect(detected.dialect).toBe('maghrebi');

    const profile = buildInitialCulturalProfile('بغيت نعرف كيفاش نشري هاد المنتج بزاف', 'يوسف');
    const prompt = buildCulturalPrompt({ ...profile, detectedDialect: 'maghrebi' });
    expect(prompt).toContain('المغاربية');
    expect(prompt).toContain('يوسف');

    // Conductor & Turn Policy fail safely when sample < 10 or DB unavailable
    mocks.poolExecute.mockResolvedValueOnce([[{ strategy: 'value_comparison', verified_count: 9 }]]);
    expect(await queryVerifiedBestStrategy(1, 'objecting')).toBeNull();
    expect(getBestStrategy(1, 'objecting')).toBeNull();

    mocks.getPool.mockResolvedValueOnce(null);
    expect(await queryVerifiedWinningPhrases(1)).toEqual([]);
    expect(getWinningPhrases(1)).toEqual([]);
    expect(await loadApprovedSalesStylePolicy(1)).toBeNull();

    // Conductor promotes verified outcome once sampleSize >= 10
    mocks.poolExecute.mockResolvedValueOnce([[{ strategy: 'value_comparison', verified_count: 12 }]]);
    expect(await queryVerifiedBestStrategy(1, 'objecting')).toBe('value_comparison');
    expect(getBestStrategy(1, 'objecting')).toBe('value_comparison');
  });
});
