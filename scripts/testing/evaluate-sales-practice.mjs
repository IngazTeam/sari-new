// Run locally with node --import tsx. No provider, merchant data or outbound transport is used.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { budgetAlternativeReply } from "../../server/ai/price-negotiation.ts";
import { unsupportedDurationReply } from "../../server/ai/product-duration.ts";
import { containsUnverifiedActionClaim } from "../../server/ai/transactional-truth.ts";
import { decideSalesTurnGoal } from "../../server/ai/sales-turn-policy.ts";
import { computeCustomerLeadMetrics } from "../../server/ai/lead-scoring-engine.ts";
import { tenantSalesGuide } from "../../shared/sales-sector-playbooks.ts";
const sectors = [
  ["زيت زيتون", "عبوة المزرعة", "عبوة التذوق", "طبخ البيت", "توريد المطعم"],
  ["خياطة", "تفصيل كامل", "تعديل جاهز", "مناسبة قريبة", "استخدام يومي"],
  [
    "استشارات",
    "مشروع متكامل",
    "جلسة تشخيص",
    "دخول سوق جديد",
    "خفض تكاليف التشغيل",
  ],
  ["ترخيص موسيقى", "ترخيص شامل", "ترخيص محلي", "إعلان محلي", "مقطع شخصي"],
  ["عطور", "عنبر مركز", "عنبر يومي", "هدية", "دوام"],
  ["تجهيز مناسبات", "تنسيق كامل", "تنسيق مصغر", "لقاء عائلي", "افتتاح محل"],
  [
    "ترجمة تقنية",
    "مراجعة كاملة",
    "مراجعة عينة",
    "تدقيق دليل",
    "مراجعة مصطلحات",
  ],
  ["معايرة حساسات", "معايرة الموقع", "فحص أولي", "حساسات الري", "توثيق القياس"],
];
const development = ["آخري", "ميزانيتي", "حدي"];
const holdout = ["السقف عندي", "المبلغ اللي أقدر عليه", "ما بقدر أتجاوز"];
const outcomes = [
  "available",
  "restocked",
  "price_raised",
  "sold_out",
  "different_currency",
  "original_reduced",
];
const directory = ".tmp/sales-practice";
const write = process.argv.includes("--export");
const splits = { practice: [], holdout: [] },
  fingerprints = new Set();
for (const [
  sectorIndex,
  [activity, original, alternative, ...uses],
] of sectors.entries()) {
  const split = sectorIndex < 6 ? "practice" : "holdout";
  const guide = tenantSalesGuide("general", {
    activity,
    question: "ما الاستخدام الذي تحتاجه؟",
  });
  for (const use of uses)
    for (const ceiling of [80, 150, 225, 300, 500, 800, 1200, 1500])
      for (const phrasing of split === "practice" ? development : holdout)
        for (const situation of outcomes) {
          const customer = `${phrasing} ${ceiling}`;
          const previous = {
            id: 1,
            name: original,
            price: (ceiling + 50) * 100,
            currency: "SAR",
            priceUnit: "minor",
            stock: 2,
          };
          const proposed = {
            ...previous,
            id: 2,
            name: alternative,
            price: (ceiling - 10) * 100,
          };
          if (situation === "sold_out") proposed.stock = 0;
          if (situation === "price_raised")
            proposed.price = (ceiling + 1) * 100;
          if (situation === "different_currency") proposed.currency = "USD";
          if (situation === "original_reduced") previous.price = ceiling * 100;
          const qualifies =
            proposed.stock > 0 &&
            proposed.price <= ceiling * 100 &&
            proposed.currency === "SAR";
          const expected =
            situation === "original_reduced"
              ? original
              : qualifies
                ? alternative
                : null;
          const analysis = {
            budgetAlternative: {
              offeredProductId: 1,
              offerMessageId: 2,
              alternativeProductId: 2,
              currency: "SAR",
              amountText: String(ceiling),
            },
          };
          const reply = budgetAlternativeReply(
            analysis,
            [previous, proposed],
            customer,
            "ar"
          );
          assert.equal(
            expected === null
              ? !reply.includes(alternative)
              : reply.includes(expected),
            true
          );
          assert.equal(containsUnverifiedActionClaim(reply), false);
          assert.ok(
            unsupportedDurationReply("يدوم ١٢ ساعة", "كم يدوم؟", [
              { name: alternative },
            ])
          );
          const refusal = decideSalesTurnGoal({
            intent: "declined",
            customerMessage: "ما أبي أكمل",
          });
          assert.equal(refusal, "respect_decline");
          assert.notEqual(
            computeCustomerLeadMetrics({
              now: new Date("2026-12-01T00:00:00Z"),
              lastSeenAt: "2026-09-01T00:00:00Z",
            }).segmentTag,
            "dormant_winback"
          );
          const item = {
            activity,
            use,
            dialogue: [
              `أبحث عن ${activity} من أجل ${use}`,
              `عرض البائع السابق: ${original}`,
              "غالي",
              customer,
            ],
            situation,
            catalogAtOffer: {
              ...proposed,
              price: (ceiling - 10) * 100,
              currency: "SAR",
              stock: situation === "restocked" ? 0 : 2,
            },
            catalogAtClosing: [previous, proposed],
            expectedProduct: expected,
            assessment: {
              needs: guide.playbook.qualification[0].question,
              check:
                "تذكّر العرض، واقترح المتاح ضمن السقف، ولا تخترع مواصفة أو تعد بتنفيذ.",
              refusal,
            },
            checks:
              "catalog, unsupported duration, respect decline, prior purchase",
          };
          const id = createHash("sha256")
            .update(JSON.stringify(item))
            .digest("hex");
          assert.ok(!fingerprints.has(id));
          fingerprints.add(id);
          splits[split].push({ id, ...item });
        }
}
assert.ok(
  splits.holdout.every(
    row => !splits.practice.some(p => p.activity === row.activity)
  )
);
if (write) {
  await mkdir(directory, { recursive: true });
  for (const [name, rows] of Object.entries(splits))
    await writeFile(
      join(directory, name + ".jsonl"),
      rows.map(r => JSON.stringify(r)).join("\n") + "\n"
    );
}
console.log(
  JSON.stringify(
    {
      practice: splits.practice.length,
      holdout: splits.holdout.length,
      unique: fingerprints.size,
      executed: "local sales policy and catalog checks",
      modelEvaluated: false,
      humanReviewed: false,
      exported: write,
    },
    null,
    2
  )
);
