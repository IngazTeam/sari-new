import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  offers: [] as any[],
  call: vi.fn(),
  history: vi.fn(),
  products: vi.fn(),
  session: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  rag: vi.fn(),
  review: vi.fn(),
  escalate: vi.fn(),
  understanding: vi.fn(),
  agent: vi.fn(),
  automatic: vi.fn(),
  loss: vi.fn(),
  byaan: vi.fn(),
  memory: vi.fn(),
}));
vi.mock("./contextual-sales-loss", () => ({ recordContextualSalesLoss: m.loss }));
vi.mock("./escalation-relay", async original => ({
  ...(await original<typeof import("./escalation-relay")>()),
  hasOpenEscalation: async () => false,
}));
vi.mock("./openai", () => ({ callGPT4: m.call }));
vi.mock("./contextual-agent-routing", async original => ({
  ...(await original<typeof import("./contextual-agent-routing")>()),
  resolveContextualAgent: m.agent,
}));
vi.mock("../db", async original => ({
  ...(await original<typeof import("../db")>()),
  getDb: async () => null,
  getPool: async () => null,
  getMerchantById: async () => ({ businessName: "متجر الاختبار" }),
  getMessagesByConversationId: m.history,
  getConversationsByMerchantId: async () => [],
  getOrCreatePersonalitySettings: async () => ({
    maxResponseLength: 200,
    tone: "professional",
  }),
  getBotSettings: async () => ({}),
  getProductsByMerchantId: (...args: unknown[]) => m.products(...args),
  getActiveFaqsForBot: async () => [],
  getDiscoveredPagesByMerchantId: async () => [],
  getWebsiteAnalysesByMerchant: async () => [],
  getKnowledgeDocByMerchantId: async () => null,
}));
const defaultProducts = [
  { id: 7, merchantId: 71, name: "الخيار المسائي", price: 12500, priceUnit: "minor", currency: "SAR", stock: 3 },
];
vi.mock("./conversation-understanding", async original => ({
  ...(await original<typeof import("./conversation-understanding")>()),
  understandConversation: m.understanding,
}));
vi.mock("./customer-memory", async original => ({
  ...(await original<typeof import("./customer-memory")>()),
  captureContextualCustomerMemory: m.memory,
  captureDirectCustomerMemory: async () => ({
    reply: null,
    forgetBeforeMessageId: 0,
  }),
  readCustomerMemory: async () => ({
    facts: [],
    revision: 0,
    forgetBeforeMessageId: 0,
  }),
}));
vi.mock("../db/customer-intelligence", () => ({
  getOrCreateProfile: async () => {
    throw Error("No optional profile");
  },
  buildProfileContext: () => "",
}));
vi.mock("./budget-ledger", () => ({
  getAiBudgetStatus: async () => ({ exceeded: false }),
}));
vi.mock("../appointment-reminders", () => ({
  handleAppointmentReminder: async () => null,
}));
vi.mock("./requested-followup", () => ({
  handleRequestedFollowup: async () => null,
}));
vi.mock("./byaan-checkout-conversation", () => ({
  handleByaanCheckout: m.byaan,
}));
vi.mock("./salla-checkout-conversation", () => ({
  handleSallaCheckout: async () => null,
}));
vi.mock("./checkout-conversation", () => ({
  handleLocalCheckout: async () => null,
}));
vi.mock("./booking-conversation", () => ({
  handleBookingConversation: async () => null,
}));
vi.mock("../db_zid", () => ({
  default: { isZidConnected: async () => false },
}));
vi.mock("./conversation-handoff", () => ({
  conversationHandoffSummary: async () => null,
  handoffPrompt: () => "",
}));
vi.mock("./session-store", () => ({
  getSessionWithFallback: m.session,
  updateSessionWithPersist: m.update,
  createSessionWithPersist: m.create,
}));
vi.mock("./sales-sector-settings", () => ({
  getSalesSectorSettings: async () => ({ playbook: undefined }),
}));
vi.mock("./next-best-action", () => ({
  loadNBAContext: async () => ({}),
  determineNextBestAction: async () => ({ promptInjection: "" }),
}));
vi.mock("./proactive-followup", () => ({
  cancelFollowUps: async () => {},
  scheduleAutomaticFollowup: m.automatic,
}));
vi.mock("./lightweight-arsenal", () => ({
  loadLightweightArsenal: async () => ({ bestSellers: [],activePromotions:m.offers }),
}));
vi.mock("./sales-arsenal", () => ({
  loadArsenal: async () => ({activePromotions:m.offers}),
  selectPersuasion: () => ({ strategy: "none", prompt: "" }),
}));
vi.mock("../automation/onboarding-interview", () => ({
  buildOnboardingContext: async () => "",
}));
vi.mock("./rag-engine", () => ({
  buildRAGContext: m.rag,
  cacheSuccessfulResponse: async () => {},
}));
vi.mock("../db/knowledge", () => ({ getBotSections: async () => [] }));
vi.mock("./learning-engine", () => ({ buildDNAPrompt: async () => "" }));
vi.mock("./customer-state", () => ({
  buildCustomerStateSummary: () => "LATE_CUSTOMER_STATE",
}));
vi.mock("./review-sales-response", () => ({ reviewSalesResponse: m.review }));
vi.mock("../db/quality-metrics", () => ({ recordMetric: async () => {} }));
vi.mock("../db/ai-directives", () => ({
  buildDirectivesPrompt: async () => "",
}));
vi.mock("./smart-escalation", () => ({
  handleSmartEscalation: m.escalate,
  evaluateSmartEscalationV2: () => ({ shouldEscalate: false }),
}));
vi.mock("./sentiment-analysis", () => ({
  analyzeSentiment: async () => ({ sentiment: "neutral" }),
  adjustResponseForSentiment: (response: string) => response,
}));
import { chatWithSari } from "./sari-personality";
import { CONTEXTUAL_REPLY_UNAVAILABLE } from "./sales-reply-prompt";
import { conversationUnderstandingIdentity } from "./conversation-understanding-context";
import { validateUnderstanding, type UnderstandingInput } from "./conversation-understanding";
import type { ConversationUnderstanding } from "./conversation-understanding-context";

const input = {
  merchantId: 71,
  conversationId: 31,
  incomingMessageId: 13,
  customerPhone: "966500000091",
  message: "طيب وضح لي الفرق بينه وبين الأول",
};
const savedHistory = [
  { id: 11, direction: "incoming", content: "أريد خيارًا يناسب وقتي" },
  { id: 12, direction: "outgoing", content: "أشرح لك الخيار المسائي؟" },
];
const state = {
  contextSchemaVersion: 3,
  contextPrompt: "SAVED_DIALOGUE_STATE",
  ragFacts: "",
  sentimentTrajectory: [],
  persuasionUsed: [],
  messageCount: 2,
};
beforeEach(() => {
  vi.resetAllMocks();
  m.products.mockResolvedValue(defaultProducts);
  m.offers=[];
  m.agent.mockResolvedValue(null);
  m.byaan.mockResolvedValue(null);
  m.memory.mockResolvedValue(1);
  m.history.mockResolvedValue([
    ...savedHistory,
    { id: 13, direction: "incoming", content: input.message },
  ]);
  m.session.mockResolvedValue(null);
  m.update.mockResolvedValue({ ...state });
  m.rag.mockResolvedValue({
    sectionsUsed: 1,
    facts: "تفصيل موثق عن المنتج.\n".repeat(2400) + "FINAL_CATALOG_FACT",
    behaviors: "",
  });
  m.review.mockImplementation(async ({ response }) => response);
  m.call.mockResolvedValue(
    "الفرق في موعد الاستخدام، ويمكنك اختيار الأنسب لوقتك."
  );
  m.understanding.mockImplementation(async source => ({
    ...source,
    model: "central-admin-model",
    analysis: {
      version: 1,
      intent: "comparing",
      goal: "compare_suitable_options",
      action: "respond",
      confidence: 0.98,
      conditional: false,
      ambiguous: false,
      targetQuoteId: null,
      targetProvider: "none",
      productIds: [7],
      sessionIndex: null,
      requestKind: "ordinary",
      sentiment: "neutral",
      topicChanged: false,
      objection: "timing",
      needs: ["ملاءمة وقت العميل"],
      unresolvedQuestions: ["الفرق بين الخيارين"],
      summary: "يقارن الموعد بما يناسب وقته.",
      nextStep: "compare",
      evidence: [{ messageId: 13, excerpt: input.message }],
    },
  }));
});
describe.each(["fast", "full"])(
  "contextual %s generation through the real reply orchestrator",
  path => {
    beforeEach(() => {
      if (path === "fast") m.session.mockResolvedValue({ ...state });
    });
    it.each(['verified', 'initial read failure', 'final read failure'])("continues the delivered offer through غالي and آخري ٣٠٠ (%s)", async availability => {
      const items = [
        { id: 7, name: "عطر العنبر المركز", price: 45000 },
        { id: 8, name: "عطر العنبر اليومي", price: 27500 },
        { id: 9, name: "عطر العنبر الخاص", price: 32500 },
      ].map(p => ({ ...p, merchantId: input.merchantId, category: "عطور", currency: "SAR", priceUnit: "minor", stock: 3 }));
      const messages: UnderstandingInput['messages'] = [];
      let draftedAlternative=false;
      m.products.mockImplementation(async (_merchant, options) => {
        if (messages.at(-1)?.content === 'آخري ٣٠٠' && (availability === 'initial read failure'
          || availability === 'final read failure' && draftedAlternative)) throw new Error('Catalog unavailable');
        return items.filter(p => !options?.ids || options.ids.includes(p.id));
      });
      const catalog = items.map(p => ({ ...p, priceMinor: p.price, provider: 'local' }));
      let prior: UnderstandingInput['previousPriceTurn'];
      const base = m.understanding.getMockImplementation()!;
      m.history.mockImplementation(async () => messages.map(m => ({ ...m, direction: m.role === 'user' ? 'incoming' : 'outgoing' })));
      m.understanding.mockImplementation(async source => {
        const opening = messages.length === 1;
        const value = await base(source);
        const model: ConversationUnderstanding = { ...value.analysis, intent: opening ? 'inquiring' : 'objecting',
          goal: opening ? 'answer_then_qualify' : 'understand_objection', topicChanged: false, objection: opening ? 'none' : 'price',
          nextStep: opening ? 'answer' : 'address_objection', productIds: [7],
          evidence: [{ messageId: source.incomingMessageId, excerpt: source.message }], needs: ['عطر عنبر'], unresolvedQuestions: [] };
        const analysis = validateUnderstanding(JSON.stringify(model), { messages, catalog, currentMessageId: source.incomingMessageId,
          targets: [], previousPriceTurn: prior });
        prior = analysis.priceObjectionRound ? { messageId: source.incomingMessageId, round: analysis.priceObjectionRound } : undefined;
        return { ...source, analysis };
      });
      const reviewer = await vi.importActual<typeof import("./review-sales-response")>("./review-sales-response");
      m.review.mockImplementation(reviewer.reviewSalesResponse);
      const drafts = ["أرشّح لك عطر العنبر المركز بسعر ٤٥٠ ريال.", "وش الحد المناسب لك؟",
        "يناسبك عطر العنبر اليومي بسعر ٢٧٥ ريال بدل عطر العنبر المركز. تحب نكمل عليه؟"];
      m.call.mockImplementation(async (_messages, options) => {
        if (options.taskType === 'sari.response.critique') return JSON.stringify({ passed: true, failures: [], suggestions: '', score: 9 });
        if (options.taskType === 'sari.response.validate') return '{"violations":[]}';
        if (options.taskType === 'sari.reply' && drafts.length) {
          draftedAlternative = drafts.length === 1;
          return drafts.shift();
        }
        throw new Error('Unexpected model call in the negotiation transcript');
      });
      const observedDrafts = vi.fn();
      async function turn(message: string) {
        const id = messages.length + 1;
        messages.push({ id, role: 'user', content: message });
        const reply = await chatWithSari({ ...input, message, incomingMessageId: id, onSalesDraft: observedDrafts });
        messages.push({ id: id + 1, role: 'assistant', content: reply, isAiReply: true });
        return reply;
      }
      expect(await turn("أبي عطر عنبر")).toContain("عطر العنبر المركز");
      expect(await turn("غالي")).toContain("وش الحد المناسب");
      expect(prior?.round).toBe(1);
      const last = await turn("آخري ٣٠٠");
      expect(prior?.round).toBe(2);
      if (availability !== 'verified') {
        expect(last).toMatch(/٣٠٠|300/);
        expect(last).toContain('ما تأكدت');
        expect(last).not.toMatch(/٢٧٥|275|عطر العنبر اليومي|وش الحد/);
        expect(observedDrafts.mock.calls.at(-1)?.[0]).toBe('guardrail');
        return;
      }
      expect(last).toContain("عطر العنبر اليومي");
      expect(last).toMatch(/٢٧٥|275/);
      expect(last).toContain("بدل عطر العنبر المركز");
      expect(last).not.toMatch(/عطر العنبر الخاص|وش الحد|خصم/);
      expect(m.call.mock.calls.filter(([, options]) => options.taskType === 'sari.reply')).toHaveLength(3);
      expect(m.review).toHaveBeenCalledTimes(3);
      expect(observedDrafts.mock.calls.map(([source]) => source)).toEqual(['model', 'model', 'model']);
      expect(observedDrafts.mock.calls[2][2]).toEqual(expect.arrayContaining([7, 8]));
    });
    it.each([true,false])('uses only fresh promotion evidence in this turn, present=%s',async present=>{
      if(present)m.offers=[{id:81,merchantId:71,title:'CURRENT_PROMOTION_EVIDENCE',description:'Current terms',type:'percentage',value:17,scope:'products',productIds:[7],categoryIds:[],minOrderAmount:0,minQuantity:1,startsAt:null,expiresAt:null,checkedAt:new Date().toISOString(),currency:null,amountUnit:'source_unspecified',customerEligibility:'not_verified',salesAttribution:'not_verified',bannerImageUrl:null}];
      m.call.mockImplementation(async messages=>{const prompt=messages.filter((r:any)=>r.role==='system').map((r:any)=>r.content).join('');expect(prompt.includes('CURRENT_PROMOTION_EVIDENCE')).toBe(present);if(present){expect(prompt).toContain('"scope":"products"');expect(prompt).toContain('"currency":null');expect(prompt).toContain('"customerEligibility":"not_verified"');}return 'هذه تفاصيل موثقة.';});
      await chatWithSari(input);expect(m.call).toHaveBeenCalledOnce();
      for(const [value] of m.create.mock.calls)expect(value.contextPrompt).not.toContain('CURRENT_PROMOTION_EVIDENCE');
    });
    it.each([false,true])('persists interpreted memory before early checkout replies, storage failure=%s',async fail=>{
      const previous=m.understanding.getMockImplementation()!;
      m.understanding.mockImplementation(async source=>{const value=await previous(source);value.analysis.memoryFacts=[{field:'fastDelivery',value:false,kind:'explicit',evidence:[{messageId:13,excerpt:input.message}]}];return value;});
      m.memory.mockImplementation(async identity=>{
        expect(identity).toEqual({merchantId:71,conversationId:31,incomingMessageId:13,customerPhone:input.customerPhone});
        expect(conversationUnderstandingIdentity()?.analysis.memoryFacts).toHaveLength(1);
        if(fail)throw Error('private storage details');return 1;
      });
      m.byaan.mockImplementation(async()=>{expect(m.memory).toHaveBeenCalledOnce();return 'هذه تفاصيل الخيار المناسب.';});
      const response=await chatWithSari(input);
      expect(response).toBe(fail?'وش تفضّل الآن، نراجع خيارًا بعينه أو تقارن بين البدائل المتاحة؟':'هذه تفاصيل الخيار المناسب.');
      if(fail)expect(m.byaan).not.toHaveBeenCalled();
      expect(m.call).not.toHaveBeenCalled();expect(response).not.toContain('private');
    });
    it.each([false, true])("projects contextual decline before the reply without breaking it on storage failure=%s", async fail => {
      const previous = m.understanding.getMockImplementation()!;
      m.understanding.mockImplementation(async source => {
        const value = await previous(source);
        value.analysis = { ...value.analysis, intent: 'declined', goal: 'respect_decline', nextStep: 'respect_decline',
          salesLoss: { status: 'declined', reason: 'timing', evidence: [{messageId:13,excerpt:input.message}] } };
        return value;
      });
      m.loss.mockImplementation(async source => {
        expect(source).toEqual({ merchantId:71,conversationId:31,incomingMessageId:13,customerPhone:input.customerPhone });
        expect(conversationUnderstandingIdentity()?.analysis.salesLoss?.reason).toBe('timing');
        if(fail) throw Error('Synthetic storage failure');
        return null;
      });
      expect(await chatWithSari(input)).toBe('الفرق في موعد الاستخدام، ويمكنك اختيار الأنسب لوقتك.');
      expect(m.loss).toHaveBeenCalledOnce(); expect(m.call).toHaveBeenCalledOnce();
    });
    it("projects a whole-opportunity decline before a checkout handler returns its own response", async () => {
      const previous = m.understanding.getMockImplementation()!;
      m.understanding.mockImplementation(async source => {
        const value = await previous(source);
        value.analysis = {...value.analysis,intent:'declined',goal:'respect_decline',nextStep:'respect_decline',action:'decline_offer',
          salesLoss:{status:'declined',reason:'other',evidence:[{messageId:13,excerpt:input.message}]}};
        return value;
      });
      m.byaan.mockImplementation(async () => {
        expect(m.loss).toHaveBeenCalledOnce(); return 'تم إيقاف العرض حسب طلبك.';
      });
      expect(await chatWithSari(input)).toBe('تم إيقاف العرض حسب طلبك.');
      expect(m.loss).toHaveBeenCalledOnce(); expect(m.call).not.toHaveBeenCalled();
    });
    it("keeps late facts, interpreted needs and both speakers in the governed reply, then runs the common review", async () => {
      m.call.mockImplementation(async (messages, options) => {
        expect(options.taskType).toBe("sari.reply");
        expect(conversationUnderstandingIdentity()?.model).toBe(
          "central-admin-model"
        );
        const systems = messages.filter(
          (message: any) => message.role === "system"
        );
        expect(systems.length).toBeGreaterThan(2);
        expect(
          messages.every(
            (message: any) =>
              typeof message.content === "string" &&
              message.content.length <= 16000
          )
        ).toBe(true);
        expect(
          systems.map((message: any) => message.content).join("")
        ).toContain("FINAL_CATALOG_FACT");
        expect(
          systems.map((message: any) => message.content).join("")
        ).toContain("LATE_CUSTOMER_STATE");
        expect(
          systems.map((message: any) => message.content).join("")
        ).toContain("ملاءمة وقت العميل");
        expect(messages.slice(-3)).toEqual([
          ...savedHistory.map(message => ({
            role: message.direction === "incoming" ? "user" : "assistant",
            content: message.content,
          })),
          { role: "user", content: input.message },
        ]);
        return "هذه مقارنة الخيارين حسب الموعد المناسب لك.";
      });
      expect(await chatWithSari(input)).toBe(
        "هذه مقارنة الخيارين حسب الموعد المناسب لك."
      );
      expect(m.call).toHaveBeenCalledOnce();
      expect(m.review).toHaveBeenCalledOnce();
      expect(m.escalate).not.toHaveBeenCalled();
      expect(m.create).toHaveBeenCalledTimes(path === "full" ? 1 : 0);
      expect(conversationUnderstandingIdentity()).toBeUndefined();
    });
    it("uses the context-selected specialist in both the prompt and identity sanitizer without a keyword override", async () => {
      m.agent.mockImplementation(async source => {
        expect(source).toMatchObject(input);
        expect(conversationUnderstandingIdentity()?.merchantId).toBe(
          input.merchantId
        );
        return {
          id: 9,
          name: "نورة",
          role: "مستشارة مبيعات",
          department: "التدريب",
          personalityPrompt: "SPECIALIST_POLICY",
          isActive: 1,
          isDefault: 0,
          sortOrder: 0,
        };
      });
      m.call.mockResolvedValue("أنا نورة، أساعدك في مقارنة الخيارات.");
      expect(await chatWithSari(input)).toBe(
        "أنا نورة، أساعدك في مقارنة الخيارات."
      );
      expect(m.agent).toHaveBeenCalledOnce();
      const prompt = m.call.mock.calls[0][0]
        .filter((v: any) => v.role === "system")
        .map((v: any) => v.content)
        .join("");
      expect(prompt).toContain("SPECIALIST_POLICY");
      expect(prompt).toContain("نورة");
      expect(prompt).toContain("لا تدّع وصول موظف");
      expect(m.escalate).not.toHaveBeenCalled();
    });
    it("does not generate a response if scoped agent assignment loses conversation authority", async () => {
      m.agent.mockRejectedValue(Error("Checkout source superseded"));
      expect(await chatWithSari(input)).toContain("تقارن بين البدائل");
      expect(m.call).not.toHaveBeenCalled();
    });
    it.each([
      "provider failure",
      "timeout",
      "API key authentication",
      "AI services are disabled by an administrator",
      "budget_exceeded",
    ])(
      "does not retry a context-free reply or invent a handoff after %s",
      async reason => {
        m.call.mockRejectedValue(Error(reason));
        expect(await chatWithSari(input)).toBe(CONTEXTUAL_REPLY_UNAVAILABLE);
        expect(m.call).toHaveBeenCalledOnce();
        expect(m.review).not.toHaveBeenCalled();
        expect(m.escalate).not.toHaveBeenCalled();
      }
    );
    it("does not pay for a reply after its saved history cannot be read", async () => {
      m.history.mockRejectedValue(Error("synthetic history failure"));
      expect(await chatWithSari(input)).toBe(CONTEXTUAL_REPLY_UNAVAILABLE);
      expect(m.call).not.toHaveBeenCalled();
      expect(m.escalate).not.toHaveBeenCalled();
    });
    it("can continue after a historical media record without text", async () => {
      m.history.mockResolvedValue([
        { id: 9, direction: "incoming", content: "" },
        ...savedHistory,
      ]);
      expect(await chatWithSari(input)).toBe(
        "الفرق في موعد الاستخدام، ويمكنك اختيار الأنسب لوقتك."
      );
      expect(m.call).toHaveBeenCalledOnce();
      expect(m.automatic).toHaveBeenCalledOnce();
      expect(m.automatic).toHaveBeenCalledWith(expect.objectContaining({ merchantId: input.merchantId, conversationId: input.conversationId, incomingMessageId: input.incomingMessageId }));
      expect(
        m.call.mock.calls[0][0].every((message: any) => message.content !== "")
      ).toBe(true);
    });
    it("rejects an oversized historical message before generation without shortening it", async () => {
      m.history.mockResolvedValue([
        { id: 11, direction: "incoming", content: "x".repeat(16001) },
      ]);
      expect(await chatWithSari(input)).toBe(CONTEXTUAL_REPLY_UNAVAILABLE);
      expect(m.call).not.toHaveBeenCalled();
    });
  }
);
