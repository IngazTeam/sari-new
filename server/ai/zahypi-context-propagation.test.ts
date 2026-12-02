import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  analyzeSentiment,
  createWeeklySentimentReport,
  getConversationsByMerchantId,
  getMerchantById,
  getMessagesByConversationId,
  getUserById,
} = vi.hoisted(() => ({
  analyzeSentiment: vi.fn(),
  createWeeklySentimentReport: vi.fn(),
  getConversationsByMerchantId: vi.fn(),
  getMerchantById: vi.fn(),
  getMessagesByConversationId: vi.fn(),
  getUserById: vi.fn(),
}));

vi.mock("../db", () => ({
  createWeeklySentimentReport,
  getConversationsByMerchantId,
  getMerchantById,
  getMessagesByConversationId,
  getUserById,
}));

vi.mock("./sentiment-analysis", () => ({ analyzeSentiment }));
vi.mock("../reports/email-sender", () => ({ sendEmail: vi.fn() }));
vi.mock("../reports/weekly-cohort", async original => ({
  ...await original<typeof import("../reports/weekly-cohort")>(),
  readWeeklyAnalysisInput: vi.fn().mockResolvedValue([{ id: 10, text: "الخدمة ممتازة", unavailable: null }]),
}));
vi.mock("./loss-detector", () => ({
  getPipelineSummary: vi.fn().mockResolvedValue({ stages: {}, lossReasons: {} }),
}));

import { generateWeeklySentimentReport } from "./weekly-sentiment";

afterEach(() => {
  vi.clearAllMocks();
});

describe("ZahyPi tenant propagation", () => {
  it("passes the report merchant to the real weekly sentiment analyzer", async () => {
    const now = new Date();
    const lastSunday = new Date(now);
    lastSunday.setDate(now.getDate() - now.getDay());
    lastSunday.setHours(12, 0, 0, 0);
    getConversationsByMerchantId.mockResolvedValue([{ id: 10, createdAt: lastSunday }]);
    getMessagesByConversationId.mockResolvedValue([{ direction: "incoming", content: "الخدمة ممتازة" }]);
    analyzeSentiment.mockResolvedValue({
      sentiment: "positive",
      confidence: 90,
      keywords: ["ممتازة"],
      reasoning: "positive message",
    });
    createWeeklySentimentReport.mockResolvedValue({ id: 1 });
    getMerchantById.mockResolvedValue(undefined);
    getUserById.mockResolvedValue(undefined);

    await generateWeeklySentimentReport(77);

    expect(analyzeSentiment).toHaveBeenCalledWith("الخدمة ممتازة", {
      merchantId: 77,
      taskType: "sari.sentiment.weekly",
    });
  });

  it("routes employee replies without unapproved AI rewriting and scopes the relay to the instance", () => {
    const source = readFileSync(new URL("../webhooks/greenapi.ts", import.meta.url), "utf8");
    expect(source).not.toContain('sari.webhook.merchant_reply_improvement');
    // Advice after an observed manual reply remains tenant-scoped; it does not replace that reply.
    expect(source).toMatch(/merchantId: instance\.merchantId,[\s\S]{0,120}taskType: 'sari\.webhook\.merchant_reply_feedback'/);
    expect(source).toMatch(/handleMerchantEscalationReply\(\{\s*merchantId: instance\.merchantId,\s*instanceRecordId: instance\.id/);
  });

  it("scopes every AI suggestion and brain analysis call to the authenticated merchant", () => {
    const suggestions = readFileSync(new URL("../routers-ai-suggestions.ts", import.meta.url), "utf8");
    // These routes delegate to the evidence-bound drafting service. Check the
    // authenticated identity through that boundary instead of counting old inline calls.
    expect(suggestions).toMatch(/generateReplySuggestions\(ctx\.merchantId,ctx\.user\.id,input\.conversationId/);
    expect(suggestions).toMatch(/generateCustomConversationReply\(ctx\.merchantId,ctx\.user\.id,input\.conversationId/);
    expect(suggestions).toMatch(/improveConversationReply\(ctx\.merchantId,input\)/);
    const drafting = readFileSync(new URL('../reply-suggestions.ts', import.meta.url), 'utf8');
    expect(drafting.match(/invokeLLM\(\{merchantId,taskType:/g)).toHaveLength(3);
    for (const task of ['suggestions', 'custom', 'improve']) {
      expect(drafting).toContain(`invokeLLM({merchantId,taskType:'sari.reply.${task}'`);
    }

    const brain = readFileSync(new URL("../routers-sari-brain.ts", import.meta.url), "utf8");
    const calls = brain.match(/invokeLLM\(\{/g) || [];
    expect(calls.length).toBeGreaterThan(0);
    expect(brain.match(/invokeLLM\(\{\s*merchantId: merchant\.id/g)).toHaveLength(calls.length);
  });

  it("propagates merchant identity through every website-analysis AI stage", () => {
    const analyzer = readFileSync(new URL("../_core/websiteAnalyzer.ts", import.meta.url), "utf8");
    expect(analyzer.match(/invokeLLM\(\{\s*merchantId,/g)).toHaveLength(5);

    const websiteRouter = readFileSync(new URL("../routers-website-analysis.ts", import.meta.url), "utf8");
    expect(websiteRouter).toMatch(/analyzer\.analyzeWebsite\(input\.url, merchant\.id\)/);
    expect(websiteRouter).toMatch(/analyzer\.extractProducts\(input\.url, scrapedHtml, allText, merchant\.id\)/);
    expect(websiteRouter).toMatch(/analyzer\.generateInsights\(insightsData, merchant\.id\)/);

    const analysisRouter = readFileSync(new URL("../routers\/analysis\.ts", import.meta.url), "utf8");
    expect(analysisRouter).toMatch(/extractImportPreview\(ctx\.merchantId, input\.websiteUrl\)/);
    const importer = readFileSync(new URL("../knowledge/website-import-extract.ts", import.meta.url), "utf8");
    expect(importer).toMatch(/analyzer\.extractProducts\(\s*websiteUrl,\s*html,\s*text,\s*merchantId\s*\)/);
    expect(importer).toMatch(/analyzer\.extractAllWithAI\(\s*allText,\s*websiteUrl,\s*siteType,\s*merchantId\s*\)/);
  });

  it.each([
    ["keyword-extraction.ts", "sari.keyword.extraction"],
    ["insights.ts", "sari.insights"],
    ["learning-engine.ts", "sari.learning.pattern_analysis"],
    ["action-selector.ts", "sari.action.selection"],
    ["supervisor-recovery.ts", "sari.supervisor.recovery"],
  ])("scopes the %s background AI path", (file, taskType) => {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    expect(source).toContain(`taskType: '${taskType}'`);
  });

  it("scopes every merchant-mode AI operation", () => {
    const source = readFileSync(new URL("./merchant-mode.ts", import.meta.url), "utf8");
    const interpreter = readFileSync(new URL("./merchant-directive-understanding.ts", import.meta.url), "utf8");
    expect(interpreter).toMatch(/taskType: ["']sari\.merchant\.intent["']/);
    expect(source).toMatch(/taskType: ["']sari\.merchant\.assistant["']/);
    // Employee reply approval now uses a durable quoted alert, never a merchant-wide draft.
    expect(source).not.toContain('_pendingReplies');
    expect(source.match(/callGPT4\(/g)).toHaveLength(1);
    expect(interpreter.match(/callGPT4\(/g)).toHaveLength(1);
    expect(source + interpreter).not.toContain('gpt-4o-mini');
  });

  it("scopes product search, product suggestions, and welcome generation", () => {
    const products = readFileSync(new URL("./product-intelligence.ts", import.meta.url), "utf8");
    expect(products).toContain("taskType: 'sari.product.search'");
    expect(products).toContain("taskType: 'sari.product.suggestions'");

    const personality = readFileSync(new URL("./sari-personality.ts", import.meta.url), "utf8");
    expect(personality).toContain("taskType: 'sari.welcome'");
  });

  it("scopes the standalone suggestion generator and keeps keyword reads non-generative", () => {
    const analysis = readFileSync(new URL("./keyword-analysis.ts", import.meta.url), "utf8");
    expect(analysis).toContain("taskType: 'sari.keyword.quick_responses'");

    const keywordRouter = readFileSync(new URL("../routers-keywords.ts", import.meta.url), "utf8");
    expect(keywordRouter).toMatch(/readKeywordRecords\(\s*ctx\.merchantId/);
    expect(keywordRouter).not.toContain("suggestQuickResponses(");
    const appRouter = readFileSync(new URL("../routers.ts", import.meta.url), "utf8");
    expect(appRouter).toContain("keywords: keywordsRouter");
    expect(appRouter).not.toContain("suggestQuickResponses(");
  });

  it("keeps OpenAI health probes non-generative", () => {
    for (const file of ["../cron/ai-health-monitor.ts", "../routers-ai-settings.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source).not.toContain("api.openai.com/v1/chat/completions");
      expect(source).not.toContain("messages: [{ role: 'user', content: 'ping' }]");
    }
    const openAi = readFileSync(new URL("./openai.ts", import.meta.url), "utf8");
    expect(openAi).toContain("`${OPENAI_API_URL}/models`");
    expect(openAi).toContain("redirect: 'error'");
    const settings = readFileSync(new URL("../routers-ai-settings.ts", import.meta.url), "utf8");
    expect(settings).toContain(".max(512)");
    expect(settings).toContain("/^sk-[A-Za-z0-9_-]+$/");
  });

  it("keeps the admin AI settings truthful about the active text provider", () => {
    const router = readFileSync(new URL("../routers-ai-settings.ts", import.meta.url), "utf8");
    expect(router).toContain("textGenerationProvider: zahyPiConfig.provider");
    expect(router).toContain('textGenerationManagedByEnvironment: zahyPiConfig.source === "environment"');
    expect(router).toContain("hasZahyPiKey: Boolean(availableZahyPiConfig.apiKey)");
    expect(router).toContain("zahyPiApiKey: maskedZahyPiKey");
    expect(router).toContain("getOpenAiApiKey");

    const page = readFileSync(new URL("../../client/src/pages/admin/AISettings.tsx", import.meta.url), "utf8");
    expect(page).toContain('<SelectItem value="openai">OpenAI</SelectItem>');
    expect(page).toContain('<SelectItem value="zahypi">ZahyPi</SelectItem>');
    expect(page).toContain("testZahyPiConnection");
    expect(page).toContain("data.isActive = aiEnabled");
    expect(page).toContain("تشغيل خدمات الذكاء الاصطناعي في ساري");
    expect(page).toContain("تكلفة OpenAI فقط؛ تكلفة ZahyPi غير متاحة");
    expect(page).toContain("يُستخدم للصوت والتضمين عند تشغيل الخدمة، ولا يُحذف عند اختيار ZahyPi.");
  });
});
