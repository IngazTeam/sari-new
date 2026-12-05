import { expect, it, vi } from "vitest";
import type { ConversationUnderstanding } from "./conversation-understanding-context";
import { generateSalesDraft } from "./price-negotiation";
const merchantCatalog = [
  {
    id: 1,
    name: "عنبر مركز",
    price: 45000,
    currency: "SAR",
    priceUnit: "minor",
    stock: 2,
  },
  {
    id: 2,
    name: "عنبر يومي",
    price: 27500,
    currency: "SAR",
    priceUnit: "minor",
    stock: 1,
  },
];
const analysis = {
  budgetAlternative: {
    offeredProductId: 1,
    offerMessageId: 2,
    alternativeProductId: 2,
    currency: "SAR",
    amountText: "٣٠٠",
  },
} as ConversationUnderstanding;
it.each(['ar', 'en'])('keeps the ceiling and withholds a stale offer on a failed final read (%s)', async language => {
  const result = await generateSalesDraft({
    analysis, products: merchantCatalog, customer: 'آخري ٣٠٠', language,
    messages: [{ role: 'user', content: 'آخري ٣٠٠' }],
    generate: async () => 'عنبر يومي بسعر ٢٧٥ ريال بدل عنبر مركز. يناسبك؟',
    refresh: async () => { throw Error('Catalog read failed'); },
  });
  expect(result).toMatchObject({ source: 'guardrail', negotiated: true });
  expect(result.text).toMatch(/٣٠٠|300/);
  expect(result.text).not.toMatch(/عنبر|٢٧٥|275/);
  expect(result.text).toContain(language === 'ar' ? 'ما تأكدت' : "couldn't verify");
});
it.each(["sold out", "new price", "model unavailable"])(
  "rereads the catalog after drafting when %s",
  async change => {
    const fresh = merchantCatalog.map(p => ({ ...p }));
    const generate = vi.fn(async () => {
      if (change === "sold out") fresh[1].stock = 0;
      if (change === "new price") fresh[1].price = 33500;
      if (change === "model unavailable") throw Error("provider unavailable");
      return "ضمن ميزانيتك عنبر يومي بسعر ٢٧٥ ريال بدل عنبر مركز. يناسبك؟";
    });
    const refresh = vi.fn(async () => fresh);
    const result = await generateSalesDraft({
      analysis,
      products: merchantCatalog,
      customer: "آخري ٣٠٠",
      language: "ar",
      messages: [
        { role: "system", content: "تعليمات المتجر" },
        { role: "user", content: "آخري ٣٠٠" },
      ],
      generate,
      refresh,
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(result.source).toBe("catalog");
    expect(result.text.includes("عنبر يومي")).toBe(
      change === "model unavailable"
    );
  }
);
