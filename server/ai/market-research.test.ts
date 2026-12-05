import { afterEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  execute: vi.fn(),
  route: vi.fn(),
  budget: vi.fn(),
}));
vi.mock("../db/connection", () => ({
  getPool: async () => ({ execute: m.execute }),
}));
vi.mock("./zahypi-client", () => ({ resolveZahyPiRuntimeConfig: m.route }));
vi.mock("./budget-ledger", () => ({ withAiBudget: m.budget }));
import { researchPublicMarket, substantiatedFindings } from "./market-research";
const statement = "يقام السوق المحلي في المدينة في الموعد المنشور.";
const candidate = {
  content: { parts: [{ text: statement }] },
  groundingMetadata: {
    groundingChunks: [
      { web: { title: "المصدر", uri: "https://example.test/event" } },
    ],
    groundingSupports: [
      { segment: { text: statement }, groundingChunkIndices: [0] },
    ],
  },
};
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("returns only claims present in the model response with associated HTTPS source chunks", () => {
  expect(substantiatedFindings(candidate)).toEqual([
    {
      statement,
      sources: [{ title: "المصدر", url: "https://example.test/event" }],
    },
  ]);
  for (const change of [
    { segment: { text: "ادعاء آخر غير موجود" }, groundingChunkIndices: [0] },
    { segment: { text: statement }, groundingChunkIndices: [9] },
  ]) {
    expect(
      substantiatedFindings({
        ...candidate,
        groundingMetadata: {
          ...candidate.groundingMetadata,
          groundingSupports: [change],
        },
      })
    ).toEqual([]);
  }
});
it("uses only approved public scope, direct transport and metered search", async () => {
  vi.stubEnv("GEMINI_API_KEY", "fixture");
  vi.stubEnv("SARI_GEMINI_RESEARCH_MODEL", "gemini-fixture");
  m.route.mockResolvedValue({ enabled: true, provider: "openai" });
  m.execute.mockResolvedValue([[{}]]);
  m.budget.mockImplementation(async (_input, op) => op({}));
  const fetcher = vi
    .fn()
    .mockResolvedValue(Response.json({ candidates: [candidate] }));
  vi.stubGlobal("fetch", fetcher);
  const scope = { activity: "زيت الزيتون", city: "جدة", country: "السعودية" };
  await expect(
    researchPublicMarket(
      7,
      { ...scope, city: "customer@example.test" },
      "2026-12-05"
    )
  ).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  expect(await researchPublicMarket(7, scope, "2026-12-05")).toHaveLength(1);
  expect(m.budget.mock.calls[0][0]).toMatchObject({
    merchantId: 7,
    provider: "gemini",
    taskType: "sari.market.research",
  });
  const request = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(request.tools).toEqual([{ google_search: {} }]);
  expect(request.contents[0].parts[0].text).not.toContain("customer");
});
