import {
  campaignPhoneLookupForms,
  normalizeCampaignPhone,
} from "../automation/campaign-guard";
import { randomInt } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { z } from "zod";
import { withPromotionReadTransaction } from "../promotion-workspace-store";
import {
  withPromotionWriteTransaction,
  PromotionWriteError,
} from "../promotion-writes";
import { policyArtifactDigest } from "./learning-policy-evaluation-bundle";
import { readSalesPaymentFact } from "./sales-payment-fact-contract";
import { databaseTimeEpoch } from "../db/time";

type Arm = "offer" | "control";
const arms: Arm[] = ["offer", "control"];
const minorAmount = z.number().int().nonnegative().safe();
export const trialCostInput = z
  .object({
    campaignId: z.number().int().positive(),
    arm: z.enum(["offer", "control"]),
    currency: z.string().regex(/^[A-Z]{3}$/),
    costsMinor: minorAmount,
    evidence: z.string().trim().min(1).max(255),
  })
  .strict();

/** Enroll the eligible audience inside the campaign's single admission transaction. */
export async function allocateMarketTrial<T extends { phone: string }>(
  db: PoolConnection,
  merchant: number,
  campaign: number,
  definition: string,
  recipients: readonly T[]
) {
  const shuffled = recipients.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const offerCount = Math.ceil(shuffled.length / 2);
  await db.execute(
    `INSERT INTO sales_market_trials(campaign_id,merchant_id,definition_digest,started_at,purchase_until,refund_until)
    VALUES(?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)+INTERVAL 14 DAY,UTC_TIMESTAMP(3)+INTERVAL 28 DAY)`,
    [campaign, merchant, definition]
  );
  for (let start = 0; start < shuffled.length; start += 200) {
    const batch = shuffled.slice(start, start + 200);
    const numbers = batch.flatMap(r => campaignPhoneLookupForms(r.phone));
    const [profiles] = await db.execute<any[]>(
      `SELECT customer_phone, lead_score, lead_grade FROM customer_profiles
      WHERE merchant_id=? AND customer_phone IN (${numbers.map(() => "?").join(",")}) AND last_scored_at IS NOT NULL
      ORDER BY last_scored_at,id`,
      [merchant, ...numbers]
    );
    const scored = new Map(
      profiles.map(p => [normalizeCampaignPhone(p.customer_phone), p])
    );
    await db.execute(
      "INSERT INTO sales_market_trial_members(campaign_id,customer_key,trial_arm,lead_score,lead_grade) VALUES " +
        batch.map(() => "(?,?,?,?,?)").join(","),
      batch.flatMap((r, i) => {
        const profile = scored.get(r.phone);
        return [
          campaign,
          policyArtifactDigest({
            version: "sales-experiment-customer.v1",
            merchantId: merchant,
            phone: r.phone,
          }),
          start + i < offerCount ? "offer" : "control",
          profile?.lead_score ?? null,
          profile?.lead_grade ?? null,
        ];
      })
    );
  }
  return shuffled.slice(0, offerCount);
}

async function readTrial(
  db: PoolConnection,
  merchant: number,
  campaign: number
) {
  const [rows] = await db.execute<any[]>(
    `SELECT t.*,UTC_TIMESTAMP(3)>=t.refund_until AS is_closed FROM sales_market_trials t
    JOIN campaigns c ON c.id=t.campaign_id AND c.merchantId=t.merchant_id WHERE t.merchant_id=? AND t.campaign_id=?`,
    [merchant, campaign]
  );
  return rows[0];
}

export async function recordMarketTrialCost(
  merchant: number,
  actor: number,
  value: z.infer<typeof trialCostInput>
) {
  const input = trialCostInput.parse(value);
  return withPromotionWriteTransaction(actor, merchant, async c => {
    const trial = await readTrial(c, merchant, input.campaignId);
    if (!trial?.is_closed) throw new PromotionWriteError("invalid");
    const params = [
      input.campaignId,
      input.arm,
      input.currency,
      input.costsMinor,
      input.evidence,
      actor,
    ];
    await c.execute(
      `INSERT INTO sales_market_trial_costs(campaign_id,trial_arm,currency,costs_minor,evidence,actor_id)
      VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE campaign_id=VALUES(campaign_id)`,
      params
    );
    const [rows] = await c.execute<any[]>(
      "SELECT costs_minor,evidence FROM sales_market_trial_costs WHERE campaign_id=? AND trial_arm=? AND currency=? FOR SHARE",
      params.slice(0, 3)
    );
    if (
      Number(rows[0]?.costs_minor) !== input.costsMinor ||
      rows[0]?.evidence !== input.evidence
    )
      throw new PromotionWriteError("stale");
    return { saved: true };
  });
}

/** Counts every assigned buyer, including those whose message was suppressed. Only verified payment captures enter sales. */
export async function marketTrialReadout(
  actor: number,
  merchant: number,
  campaign: number
) {
  return withPromotionReadTransaction(actor, merchant, async db => {
    const trial = await readTrial(db, merchant, campaign);
    if (!trial) return null;
    const start = databaseTimeEpoch(trial.started_at),
      end = databaseTimeEpoch(trial.purchase_until),
      cutoff = databaseTimeEpoch(trial.refund_until);
    const [members] = await db.execute<any[]>(
      "SELECT trial_arm,COUNT(*) AS n, COUNT(lead_score) AS scored FROM sales_market_trial_members WHERE campaign_id=? GROUP BY trial_arm",
      [campaign]
    );
    const [rows] = await db.execute<any[]>(
      `SELECT f.*,m.trial_arm FROM sales_market_trial_members m
      JOIN ai_sales_payment_facts f ON f.customer_key=m.customer_key AND f.merchant_id=?
      WHERE m.campaign_id=? AND f.created_at>=? AND f.created_at<DATE_ADD(?,INTERVAL 1 SECOND) ORDER BY f.id LIMIT 10001`,
      [merchant, campaign, trial.started_at, trial.refund_until]
    );
    if (rows.length > 10000) throw Error("market_trial:readout_limit");
    const captures = new Map<
      number,
      {
        customer: string;
        arm: Arm;
        currency: string;
        amount: number;
        target: number;
        kind: string;
        at: number;
        refunded: number;
      }
    >();
    const facts = rows.map(row => ({
      arm: row.trial_arm as Arm,
      fact: readSalesPaymentFact(row).snapshot,
    }));
    for (const { arm, fact } of facts) {
      const at = Date.parse(fact.verifiedAt);
      if (
        fact.event === "captured" &&
        at >= start &&
        at < end &&
        fact.customerKey
      )
        captures.set(fact.paymentId, {
          customer: fact.customerKey,
          arm,
          currency: fact.currency,
          amount: fact.amountMinor,
          target: fact.targetId,
          kind: fact.targetKind,
          at,
          refunded: 0,
        });
    }
    for (const { fact } of facts) {
      const capture = captures.get(fact.paymentId),
        at = Date.parse(fact.verifiedAt);
      if (fact.event !== "refunded" || !capture || at >= cutoff) continue;
      if (
        capture.customer !== fact.customerKey ||
        capture.currency !== fact.currency ||
        capture.amount !== fact.amountMinor ||
        capture.target !== fact.targetId ||
        capture.kind !== fact.targetKind ||
        at < capture.at
      )
        throw Error("market_trial:refund_evidence");
      capture.refunded = capture.amount;
    }
    const [refunds] = await db.execute<any[]>(
      `SELECT r.payment_id,r.currency,r.amount,r.status,r.completed_at,r.created_at
      FROM sales_market_trial_members m JOIN ai_sales_payment_facts f ON f.customer_key=m.customer_key AND f.merchant_id=? AND f.event_type='captured'
      JOIN payment_refunds r ON r.payment_id=f.payment_id AND r.merchant_id=f.merchant_id
      WHERE m.campaign_id=? AND r.created_at<? AND f.created_at>=? AND f.created_at<DATE_ADD(?, INTERVAL 1 SECOND) AND r.status IN ('completed','pending') LIMIT 10001`,
      [
        merchant,
        campaign,
        trial.refund_until,
        trial.started_at,
        trial.purchase_until,
      ]
    );
    if (refunds.length > 10000) throw Error("market_trial:readout_limit");
    const partials = new Map<number, number>();
    let unresolved = false;
    for (const refund of refunds) {
      const payment = Number(refund.payment_id),
        capture = captures.get(payment);
      if (!capture || capture.refunded === capture.amount) continue;
      if (refund.status === "pending" || !refund.completed_at) {
        unresolved = true;
        continue;
      }
      if (databaseTimeEpoch(refund.completed_at) >= cutoff) continue;
      const amount = Number(refund.amount);
      if (
        refund.currency !== capture.currency ||
        !Number.isSafeInteger(amount) ||
        amount <= 0
      )
        throw Error("market_trial:refund_evidence");
      partials.set(payment, (partials.get(payment) ?? 0) + amount);
    }
    for (const [payment, total] of Array.from(partials)) {
      const capture = captures.get(payment)!;
      if (total > capture.amount) throw Error("market_trial:refund_evidence");
      capture.refunded = total;
    }
    const [costs] = await db.execute<any[]>(
      "SELECT trial_arm,currency,costs_minor FROM sales_market_trial_costs WHERE campaign_id=?",
      [campaign]
    );
    const currencies = Array.from(
      new Set<string>([
        ...Array.from(captures.values(), x => x.currency),
        ...costs.map(x => String(x.currency)),
      ])
    ).sort();
    const groups = arms.map(arm => {
      const assigned = Number(members.find(m => m.trial_arm === arm)?.n ?? 0);
      const scored = Number(
        members.find(m => m.trial_arm === arm)?.scored ?? 0
      );
      const group = Array.from(captures.values()).filter(x => x.arm === arm);
      const buyers = new Set(
        group.filter(x => x.refunded < x.amount).map(x => x.customer)
      ).size;
      const amounts = currencies.map(currency => {
        const net = minorAmount.parse(
          group
            .filter(x => x.currency === currency)
            .reduce((s, x) => s + x.amount - x.refunded, 0)
        );
        const cost = costs.find(
          c => c.currency === currency && c.trial_arm === arm
        );
        const costsMinor = cost
          ? minorAmount.parse(Number(cost.costs_minor))
          : null;
        return {
          currency,
          netMinor: net,
          costsMinor,
          marginMinor:
            trial.is_closed && !unresolved && costsMinor !== null
              ? net - costsMinor
              : null,
        };
      });
      return { arm, assigned, scored, buyers, amounts };
    });
    return {
      actorId: actor,
      merchantId: merchant,
      campaignId: campaign,
      closed: Boolean(trial.is_closed),
      unresolved,
      endsAt: new Date(cutoff).toISOString(),
      groups,
      marginDifferences: currencies.flatMap(currency => {
        const [offer, control] = groups.map(
          g => g.amounts.find(a => a.currency === currency)?.marginMinor
        );
        if (
          offer == null ||
          control == null ||
          !groups.every(g => g.assigned > 0)
        )
          return [];
        return [
          {
            currency,
            minorPerAssigned:
              offer / groups[0].assigned - control / groups[1].assigned,
          },
        ];
      }),
      observedDifferencePp:
        trial.is_closed && !unresolved && groups.every(g => g.assigned > 0)
          ? 100 *
            (groups[0].buyers / groups[0].assigned -
              groups[1].buyers / groups[1].assigned)
          : null,
    };
  });
}
