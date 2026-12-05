import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPool, closeDb } from "../db/connection";
import {
  createDisposableMerchant,
  cleanupDisposableMerchants,
} from "../tests/helpers/disposable-merchant";
import { enqueueCampaignDeliveries } from "../automation/campaign-delivery-outbox";
import { campaignDefinitionKey } from "../campaign-definition";
import { marketTrialReadout, recordMarketTrialCost } from "./market-trial";
import { policyArtifactDigest } from "./learning-policy-evaluation-bundle";

describe.skipIf(!process.env.DATABASE_URL)(
  "market campaign payment measurement",
  () => {
    let owner: Awaited<ReturnType<typeof createDisposableMerchant>>,
      other: typeof owner;
    beforeEach(async () => {
      owner = await createDisposableMerchant("offer");
      other = await createDisposableMerchant("comparison");
    });
    afterEach(async () => {
      await cleanupDisposableMerchants([owner.userId, other.userId]);
    });
    afterAll(closeDb);
    async function query(sql: string, params: any[] = []) {
      return (await (await getPool())!.execute<any>(sql, params))[0];
    }
    const phones = [
      "966500000031",
      "966500000032",
      "966500000033",
      "966500000034",
    ];
    function customerKey(phone: string) {
      return policyArtifactDigest({
        version: "sales-experiment-customer.v1",
        merchantId: owner.merchantId,
        phone,
      });
    }
    async function draft(measured = true) {
      const definition = {
        name: "Offer",
        message: "Reviewed offer",
        status: "draft",
        targetAudience: null,
        imageUrl: null,
        scheduledAt: null,
      };
      const { insertId } = await query(
        "INSERT INTO campaigns(merchantId,name,message,market_measurement) VALUES (?,?,?,?)",
        [
          owner.merchantId,
          definition.name,
          definition.message,
          Number(measured),
        ]
      );
      return {
        merchantId: owner.merchantId,
        campaignId: Number(insertId),
        expectedDefinition: campaignDefinitionKey(definition),
      };
    }
    it("sends to the assigned offer group only, freezes scores, and compares observed purchases and documented costs by currency", async () => {
      const input = await draft(),
        merchant = owner.merchantId,
        campaign = input.campaignId;
      const cost = {
        campaignId: campaign,
        arm: "offer" as const,
        currency: "SAR",
        costsMinor: 1200,
        evidence: "fixture-cost-ledger",
      };
      await query(
        "INSERT INTO customer_profiles(merchant_id,customer_phone,lead_score,lead_grade,last_scored_at) VALUES (?, ?,75,'B',UTC_TIMESTAMP(3))",
        [merchant, "+" + phones[0]]
      );
      const recipients = phones
        .concat("+" + phones[0])
        .map(phone => ({ phone }));
      const send = () => enqueueCampaignDeliveries({ ...input, recipients });
      expect(await send()).toEqual({ queued: 2 });
      await expect(send()).rejects.toThrow();
      const members = await query(
        "SELECT * FROM sales_market_trial_members WHERE campaign_id=?",
        [campaign]
      );
      const delivered = await query(
        "SELECT customer_phone FROM campaign_delivery_outbox WHERE campaign_id=?",
        [campaign]
      );
      expect(members).toHaveLength(4);
      expect(
        delivered.map((r: any) => customerKey(r.customer_phone)).sort()
      ).toEqual(
        members
          .filter((m: any) => m.trial_arm === "offer")
          .map((m: any) => m.customer_key)
          .sort()
      );
      await query(
        "UPDATE customer_profiles SET lead_score=0 WHERE merchant_id=?",
        [merchant]
      );
      expect(
        members.find((m: any) => m.customer_key === customerKey(phones[0]))
      ).toMatchObject({ lead_score: 75, lead_grade: "B" });
      expect(
        await marketTrialReadout(other.userId, other.merchantId, campaign)
      ).toBeNull();
      await expect(
        recordMarketTrialCost(merchant, owner.userId, cost)
      ).rejects.toThrow("invalid");
      await expect(
        marketTrialReadout(other.userId, merchant, campaign)
      ).rejects.toThrow("forbidden");
      await expect(
        recordMarketTrialCost(merchant, other.userId, cost)
      ).rejects.toThrow("forbidden");
      const open = await marketTrialReadout(owner.userId, merchant, campaign);
      expect(open?.observedDifferencePp).toBeNull();
      expect(open?.groups.reduce((sum, g) => sum + g.scored, 0)).toBe(1);
      const day = 86400000,
        start = Date.now() - 30 * day;
      const datetime = (t: number) =>
        new Date(t).toISOString().slice(0, 23).replace("T", " ");
      await query(
        "UPDATE sales_market_trials SET started_at=?,purchase_until=?,refund_until=? WHERE campaign_id=?",
        [
          datetime(start),
          datetime(start + 14 * day),
          datetime(start + 28 * day),
          campaign,
        ]
      );
      const offer = members.find(
        (m: any) => m.trial_arm === "offer"
      ).customer_key;
      const control = members.find(
        (m: any) => m.trial_arm === "control"
      ).customer_key;
      async function payment(key: string, currency: string, amount: number) {
        const { insertId } = await query(
          "INSERT INTO order_payments(merchant_id,customer_phone,amount,currency,status) VALUES (?,?,?,?,'captured')",
          [merchant, phones.find(p => customerKey(p) === key), amount, currency]
        );
        return Number(insertId);
      }
      async function fact(
        paymentId: number,
        key: string,
        currency: string,
        amountMinor: number,
        event: "captured" | "refunded",
        days: number,
        kind: "order" | "booking" = "order"
      ) {
        const snapshot = {
          version: "tap-sales-payment-fact.v1",
          merchantId: merchant,
          paymentId,
          event,
          targetKind: kind,
          targetId: paymentId,
          customerKey: key,
          amountMinor,
          currency,
          verifiedAt: new Date(start + days * day).toISOString(),
          timeBasis: "local_verified_transition",
          refundExtent: event === "captured" ? "none" : "full",
          source: "canonical_tap_payment",
        };
        await query(
          "INSERT INTO ai_sales_payment_facts(merchant_id,payment_id,event_type,target_kind,target_id,customer_key,fact_digest,snapshot,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
          [
            merchant,
            paymentId,
            event,
            kind,
            paymentId,
            key,
            policyArtifactDigest(snapshot),
            JSON.stringify(snapshot),
            datetime(start + days * day),
          ]
        );
      }
      const order = await payment(offer, "SAR", 6000),
        booking = await payment(control, "SAR", 4000),
        usd = await payment(offer, "USD", 500);
      await fact(order, offer, "SAR", 6000, "captured", 1);
      await fact(booking, control, "SAR", 4000, "captured", 2, "booking");
      await fact(booking, control, "SAR", 4000, "refunded", 16, "booking");
      await fact(usd, offer, "USD", 500, "captured", 3, "booking");
      await fact(
        await payment(control, "SAR", 9999),
        control,
        "SAR",
        9999,
        "captured",
        14
      );
      const { insertId: refund } = await query(
        "INSERT INTO payment_refunds(payment_id,merchant_id,amount,currency,reason,status,created_at) VALUES (?, ?,800,'SAR','fixture','pending',?)",
        [order, merchant, datetime(start + 10 * day)]
      );
      const pending = await marketTrialReadout(
        owner.userId,
        merchant,
        campaign
      );
      expect(pending).toMatchObject({
        unresolved: true,
        observedDifferencePp: null,
        marginDifferences: [],
      });
      await query(
        "UPDATE payment_refunds SET status='completed',completed_at=? WHERE id=?",
        [datetime(start + 12 * day), refund]
      );
      const beforeCost = await marketTrialReadout(
        owner.userId,
        merchant,
        campaign
      );
      expect(beforeCost?.groups[0].amounts).toEqual([
        {
          currency: "SAR",
          netMinor: 5200,
          costsMinor: null,
          marginMinor: null,
        },
        { currency: "USD", netMinor: 500, costsMinor: null, marginMinor: null },
      ]);
      await expect(
        recordMarketTrialCost(other.merchantId, other.userId, cost)
      ).rejects.toThrow();
      await Promise.all(
        [1, 2].map(() => recordMarketTrialCost(merchant, owner.userId, cost))
      );
      await expect(
        recordMarketTrialCost(merchant, owner.userId, {
          ...cost,
          costsMinor: 0,
        })
      ).rejects.toThrow("stale");
      await recordMarketTrialCost(merchant, owner.userId, {
        ...cost,
        arm: "control",
        costsMinor: 0,
      });
      const final = await marketTrialReadout(owner.userId, merchant, campaign);
      expect(final).toMatchObject({
        closed: true,
        unresolved: false,
        observedDifferencePp: 50,
        marginDifferences: [{ currency: "SAR", minorPerAssigned: 2000 }],
        groups: [
          { arm: "offer", assigned: 2, buyers: 1 },
          { arm: "control", assigned: 2, buyers: 0 },
        ],
      });
      await query(
        "UPDATE ai_sales_payment_facts SET fact_digest=REPEAT('0',64) WHERE merchant_id=? AND payment_id=?",
        [merchant, order]
      );
      await expect(
        marketTrialReadout(owner.userId, merchant, campaign)
      ).rejects.toThrow();
    });
    it("serves a single eligible buyer and withholds comparisons with an empty arm", async () => {
      const input = await draft();
      expect(
        await enqueueCampaignDeliveries({
          ...input,
          recipients: [{ phone: phones[0] }],
        })
      ).toEqual({ queued: 1 });
      expect(
        await marketTrialReadout(
          owner.userId,
          owner.merchantId,
          input.campaignId
        )
      ).toMatchObject({
        groups: [{ assigned: 1 }, { assigned: 0 }],
        observedDifferencePp: null,
        marginDifferences: [],
      });
    });
    it("preserves full delivery for an ordinary campaign", async () => {
      const input = await draft(false);
      expect(
        await enqueueCampaignDeliveries({
          ...input,
          recipients: phones.map(phone => ({ phone })),
        })
      ).toEqual({ queued: 4 });
      expect(
        await marketTrialReadout(
          owner.userId,
          owner.merchantId,
          input.campaignId
        )
      ).toBeNull();
    });
  }
);
