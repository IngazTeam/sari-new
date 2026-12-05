import { z } from "zod";
import { readBoundedProviderBody } from "./bounded-provider-body";
import { publicWebsiteUrl } from "../security/public-website";
import { getPool } from "../db/connection";
import { withAiBudget } from "./budget-ledger";
import { resolveZahyPiRuntimeConfig } from "./zahypi-client";
import { publicMarketTerm } from "../../shared/sales-sector-playbooks";

export const marketScope = z
  .object({
    activity: publicMarketTerm,
    city: publicMarketTerm.max(64),
    country: publicMarketTerm.max(64),
  })
  .strict();
export type MarketScope = z.infer<typeof marketScope>;
export type MarketFinding = {
  statement: string;
  sources: Array<{ title: string; url: string }>;
};
export function substantiatedFindings(candidate: any): MarketFinding[] {
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  const parts = candidate?.content?.parts;
  const supports = candidate?.groundingMetadata?.groundingSupports;
  if (
    !Array.isArray(parts) ||
    !Array.isArray(supports) ||
    !Array.isArray(chunks)
  )
    return [];
  const findings: MarketFinding[] = [];
  for (const support of supports.slice(0, 24)) {
    const segment = support?.segment,
      statement = segment?.text;
    const part = parts[segment?.partIndex ?? 0];
    if (
      typeof statement !== "string" ||
      statement.trim().length < 8 ||
      statement.length > 800 ||
      part?.thought ||
      typeof part?.text !== "string" ||
      !part.text.includes(statement)
    )
      continue;
    const sources = new Map<string, { title: string; url: string }>();
    for (const idx of Array.isArray(support.groundingChunkIndices)
      ? support.groundingChunkIndices
      : []) {
      if (!Number.isSafeInteger(idx) || idx < 0) continue;
      const web = chunks[idx]?.web;
      if (
        typeof web?.uri !== "string" ||
        web.uri.length > 2000 ||
        typeof web.title !== "string"
      )
        continue;
      try {
        const url = publicWebsiteUrl(web.uri);
        sources.set(url.href, {
          title: web.title.slice(0, 140),
          url: url.href,
        });
      } catch {
        /* unresolved source */
      }
    }
    if (sources.size && !findings.some(x => x.statement === statement))
      findings.push({
        statement,
        sources: Array.from(sources.values()).slice(0, 3),
      });
    if (findings.length === 4) break;
  }
  return findings;
}

export async function researchPublicMarket(
  merchantId: number,
  input: MarketScope,
  day: string
) {
  const scope = marketScope.parse(input);
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw Error("Invalid research day");
  const model = process.env.SARI_GEMINI_RESEARCH_MODEL?.trim(),
    key = process.env.GEMINI_API_KEY?.trim();
  if (!model || !/^gemini-[a-zA-Z0-9.-]{1,95}$/.test(model) || !key)
    throw Error("Research route unavailable");
  const route = await resolveZahyPiRuntimeConfig(undefined, { refresh: true });
  if (!route.enabled || route.provider !== "openai")
    throw Error("Direct AI profile unavailable");
  const pool = await getPool();
  if (!pool) throw Error("Research storage unavailable");
  const [prices] = await pool.execute<any[]>(
    "SELECT 1 FROM ai_price_cards WHERE provider='gemini' AND model=? AND enabled=1 AND flat_micro_usd>0",
    [model]
  );
  if (!prices.length) throw Error("Grounding fee has no approved price");
  const prompt =
    "ابحث عن مناسبات محلية وفرص سوق قريبة وذات صلة بالنشاط والمكان والتاريخ في البيانات التالية. اذكر تاريخ كل مناسبة ودليلها العلني. أجب بالعربية. لا تصف عملاء ولا تخمن مبيعات أو خصمًا.\n" +
    JSON.stringify({ ...scope, day });
  const result = await withAiBudget(
    {
      merchantId,
      provider: "gemini",
      model,
      taskType: "sari.market.research",
      inputTokens: Buffer.byteLength(prompt),
      maxOutputTokens: 1600,
    },
    async () => {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            tools: [{ google_search: {} }],
            generationConfig: { maxOutputTokens: 1600 },
          }),
        }
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw Error("Search unavailable");
      }
      return JSON.parse(
        (
          await readBoundedProviderBody(response, "Gemini Search", 256 * 1024)
        ).toString("utf8")
      );
    },
    r =>
      r?.usageMetadata && {
        prompt_tokens: r.usageMetadata.promptTokenCount,
        completion_tokens:
          r.usageMetadata.totalTokenCount - r.usageMetadata.promptTokenCount,
      }
  );
  return substantiatedFindings(result?.candidates?.[0]);
}
