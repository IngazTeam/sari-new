import { expect, it, vi } from "vitest";
import { runDailyLeadIntelligenceJob } from "./lead-scoring-engine";
const execute = vi.hoisted(() => vi.fn());
const release = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({
  getPool: async () => ({
    execute,
    getConnection: async () => ({
      execute,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release,
    }),
  }),
}));
it("refreshes the next tenant page under the same daily lock", async () => {
  const pages: number[] = [],
    refreshed: number[] = [];
  execute.mockImplementation(async (sql: string, params: number[]) => {
    if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
    if (sql.includes("RELEASE_LOCK")) return [[{ released: 1 }]];
    if (sql.includes("FROM merchants WHERE id=")) return [[{ id: params[0] }]];
    if (sql.includes("SELECT DISTINCT merchant_id")) {
      pages.push(params[0]);
      return [
        params[0] === 0
          ? Array.from({ length: 1000 }, (_, i) => ({ merchantId: i + 1 }))
          : [{ merchantId: 1007 }],
      ];
    }
    if (sql.includes("verified_purchase_count")) refreshed.push(params[0]);
    return [[]];
  });
  expect(await runDailyLeadIntelligenceJob()).toEqual({
    merchantsProcessed: 1001,
  });
  expect(pages).toEqual([0, 1000]);
  expect(new Set(refreshed).size).toBe(1001);
  expect(refreshed.at(-1)).toBe(1007);
  expect(release).toHaveBeenCalledTimes(1002);
});
