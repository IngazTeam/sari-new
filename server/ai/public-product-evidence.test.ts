import { afterEach, expect, it, vi } from "vitest";
import {
  publicProductEvidence,
  researchSalesProductEvidence,
  productReviewFacts,
} from "./public-product-evidence";
import { unsupportedDurationReply } from "./product-duration";
import type { ConversationUnderstanding } from "./conversation-understanding-context";
const transport = vi.hoisted(() => vi.fn());
const catalog = vi.hoisted(() => vi.fn());
vi.mock("../db/connection", () => ({
  getPool: async () => ({ execute: catalog }),
}));
vi.mock("../security/public-website", async original => ({
  ...(await original<typeof import("../security/public-website")>()),
  requestPublicWebsite: transport,
}));
const product = {
  id: 2,
  merchantId: 8,
  name: "عنبر يومي",
  sku: "amber-daily",
  productUrl: "https://shop.example.test/p/amber",
};
const analysis = {
  productIds: [2],
  intent: "inquiring",
  action: "respond",
} as ConversationUnderstanding;
const description = "يدوم ٨ ساعات على القماش";
function page(name: string, url = product.productUrl, sku: string | null = product.sku) {
  return {
    ok: true,
    url,
    headers: new Headers({ "Content-Type": "text/html" }),
    text: async () =>
      '<script type="application/ld+json">' +
      JSON.stringify({
        "@type": "Product",
        name,
        ...(sku ? { sku } : {}),
        description,
      }) +
      "</script>",
  };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it("attributes a related fragrance duration to the named comparable only and keeps the original unverified", async () => {
  vi.stubEnv("SARI_PUBLIC_PRODUCT_RESEARCH", "true");
  const primary = {
    ...product,
    name: "Amber daily EDP",
    productUrl: undefined,
  };
  catalog.mockResolvedValue([
    [
      {
        id: 9,
        name: "Amber classic EDP",
        nameAr: "العنبر الكلاسيكي",
        descriptionAr: "يدوم ٦ ساعات على القماش",
      },
    ],
  ]);
  const ref = await researchSalesProductEvidence(
    8,
    analysis,
    [primary],
    "كم يدوم؟"
  );
  expect(ref).toMatchObject({ comparisonOnly: true, relatedProductId: 9 });
  const facts = productReviewFacts([primary], ref);
  const correction = unsupportedDurationReply(
    "يدوم ٦ ساعات على الجلد",
    "كم يدوم؟",
    facts
  );
  expect(correction).toContain("مدة هذا العطر غير موثقة");
  expect(correction).toContain("العنبر الكلاسيكي");
  expect(correction).toContain("على القماش");
  expect(unsupportedDurationReply(correction!, "كم يدوم؟", facts)).toBeNull();
  catalog.mockResolvedValue([
    [{ id: 9, name: "Amber classic EDT", descriptionAr: "يدوم ٦ ساعات" }],
  ]);
  expect(
    await researchSalesProductEvidence(8, analysis, [primary], "كم يدوم؟")
  ).toBeNull();
  expect(transport).not.toHaveBeenCalled();
});
it("recovers the exact product specification and respects its conditions without sending any customer text", async () => {
  vi.stubEnv("SARI_PUBLIC_PRODUCT_RESEARCH", "true");
  transport.mockResolvedValue(page(product.name));
  const evidence = await publicProductEvidence(
    8,
    analysis,
    [product],
    "كم يدوم؟ رقم طلبي خاص"
  );
  expect(evidence).toMatchObject({
    id: 2,
    description,
    source: product.productUrl,
  });
  expect(transport).toHaveBeenCalledWith(product.productUrl, {
    timeoutMs: 3000,
  });
  const facts = productReviewFacts([product], evidence);
  expect(unsupportedDurationReply(description, "كم يدوم؟", facts)).toBeNull();
  expect(
    unsupportedDurationReply("يدوم ٨ ساعات على الجلد", "كم يدوم؟", facts)
  ).toBeTruthy();
  expect(
    unsupportedDurationReply("يدوم ٨ ساعات", "كم يدوم؟", facts)
  ).toBeTruthy();
});
it("ignores a similar name, redirected listing, foreign tenant and URL containing private query parameters", async () => {
  vi.stubEnv("SARI_PUBLIC_PRODUCT_RESEARCH", "true");
  transport
    .mockResolvedValueOnce(page("عنبر مركز"))
    .mockResolvedValueOnce(page(product.name,product.productUrl,null))
    .mockResolvedValueOnce(
      page(product.name, "https://other.example.test/item")
    );
  for (let i = 0; i < 3; i++)
    expect(
      await publicProductEvidence(8, analysis, [product], "كم يدوم؟")
    ).toBeNull();
  expect(
    await publicProductEvidence(9, analysis, [product], "كم يدوم؟")
  ).toBeNull();
  expect(
    await publicProductEvidence(
      8,
      analysis,
      [{ ...product, productUrl: product.productUrl + "?customer=private" }],
      "كم يدوم؟"
    )
  ).toBeNull();
  expect(transport).toHaveBeenCalledTimes(3);
});
