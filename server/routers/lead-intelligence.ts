import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { protectedProcedure, router } from '../_core/trpc';
import { getMerchantByUserId, getPool } from '../db';
import { reserveApiRateLimit } from '../api/distributed-rate-limit';
import {
  generateMerchantCampaignProposals,
  refreshMerchantLeadScores,
} from '../ai/lead-scoring-engine';

const validSegmentTags = [
  'hot_ready_to_buy',
  'vip_repeat',
  'high_intent_delayed',
  'price_sensitive',
  'post_purchase_upsell',
  'dormant_winback',
  'new_lead',
  'opted_out',
] as const;

const overviewInputSchema = z
  .object({
    segmentTag: z.enum(validSegmentTags).optional(),
    leadGrade: z.enum(['A', 'B', 'C', 'D']).optional(),
    purchasingPower: z.enum(['budget', 'mid', 'premium', 'vip']).optional(),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict()
  .optional();

const updateProposalStatusInput = z
  .object({
    proposalId: z.number().int().positive(),
    status: z.enum(['approved', 'dismissed', 'launched']),
  })
  .strict();

async function resolveAuthorizedMerchantId(userId: number): Promise<number> {
  const merchant = await getMerchantByUserId(userId);
  if (merchant) {
    return Number(merchant.id);
  }
  const pool = await getPool();
  if (pool) {
    try {
      const [rows] = await pool.execute(
        `SELECT merchant_id AS merchantId
           FROM merchant_members
          WHERE user_id = ? AND status = 'active' AND role IN ('owner','admin','manager','supervisor','sales')
          LIMIT 1`,
        [userId],
      );
      const memberMerchantId = Number((Array.isArray(rows) ? (rows as any[])[0]?.merchantId : 0) || 0);
      if (Number.isSafeInteger(memberMerchantId) && memberMerchantId > 0) {
        return memberMerchantId;
      }
    } catch {
      // Fall through to FORBIDDEN when membership table unavailable
    }
  }
  throw new TRPCError({ code: 'FORBIDDEN', message: 'Merchant access required' });
}

function safeJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function maskPhone(phone: string): string {
  const raw = String(phone || '');
  if (raw.length <= 6) return '***';
  return `${raw.slice(0, 4)}****${raw.slice(-3)}`;
}

export const leadIntelligenceRouter = router({
  overview: protectedProcedure
    .input(overviewInputSchema)
    .query(async ({ ctx, input }) => {
      const merchantId = await resolveAuthorizedMerchantId(ctx.user.id);
      const pool = await getPool();
      const empty = {
        merchantId,
        totalScored: 0,
        gradeCounts: { A: 0, B: 0, C: 0, D: 0 },
        avgResponseDelaySec: null as number | null,
        vipAndPremiumCount: 0,
        optedOutCount: 0,
        segmentBreakdown: [] as Array<{ segmentTag: string; count: number }>,
        purchasingPowerBreakdown: [] as Array<{ purchasingPower: string; count: number }>,
        leads: [] as Array<any>,
        proposals: [] as Array<any>,
      };
      if (!pool) return empty;

      const [aggRows] = await pool.execute(
        `SELECT
           COUNT(*) AS totalScored,
           SUM(CASE WHEN lead_grade = 'A' THEN 1 ELSE 0 END) AS gradeA,
           SUM(CASE WHEN lead_grade = 'B' THEN 1 ELSE 0 END) AS gradeB,
           SUM(CASE WHEN lead_grade = 'C' THEN 1 ELSE 0 END) AS gradeC,
           SUM(CASE WHEN lead_grade = 'D' THEN 1 ELSE 0 END) AS gradeD,
           SUM(CASE WHEN purchasing_power IN ('vip', 'premium') AND segment_tag <> 'opted_out' THEN 1 ELSE 0 END) AS vipAndPremiumCount,
           SUM(CASE WHEN segment_tag = 'opted_out' THEN 1 ELSE 0 END) AS optedOutCount,
           ROUND(AVG(CASE WHEN avg_response_delay_sec IS NOT NULL AND segment_tag <> 'opted_out' THEN avg_response_delay_sec ELSE NULL END)) AS avgDelay
         FROM customer_profiles
        WHERE merchant_id = ?`,
        [merchantId],
      );
      const agg = (Array.isArray(aggRows) ? (aggRows as any[])[0] : null) || {};

      const [segRows] = await pool.execute(
        `SELECT segment_tag AS segmentTag, COUNT(*) AS cnt
           FROM customer_profiles
          WHERE merchant_id = ?
          GROUP BY segment_tag
          ORDER BY cnt DESC`,
        [merchantId],
      );

      const [powRows] = await pool.execute(
        `SELECT purchasing_power AS purchasingPower, COUNT(*) AS cnt
           FROM customer_profiles
          WHERE merchant_id = ?
          GROUP BY purchasing_power
          ORDER BY cnt DESC`,
        [merchantId],
      );

      const whereParts: string[] = ['merchant_id = ?'];
      const params: any[] = [merchantId];
      if (input?.segmentTag) {
        whereParts.push('segment_tag = ?');
        params.push(input.segmentTag);
      }
      if (input?.leadGrade) {
        whereParts.push('lead_grade = ?');
        params.push(input.leadGrade);
      }
      if (input?.purchasingPower) {
        whereParts.push('purchasing_power = ?');
        params.push(input.purchasingPower);
      }
      const limit = Math.trunc(Math.min(200, Math.max(1, Number(input?.limit ?? 50))));

      const [leadRows] = await pool.execute(
        `SELECT id, customer_phone AS customerPhone, display_name AS displayName,
                lead_score AS leadScore, lead_grade AS leadGrade,
                interest_score AS interestScore, recency_score AS recencyScore,
                purchase_propensity AS purchasePropensity, purchasing_power AS purchasingPower,
                avg_response_delay_sec AS avgResponseDelaySec,
                preferred_contact_hour AS preferredContactHour,
                primary_interests_json AS primaryInterestsJson,
                segment_tag AS segmentTag, next_best_action AS nextBestAction,
                total_spent AS totalSpent, verified_purchase_count AS verifiedPurchaseCount,
                last_seen_at AS lastSeenAt, last_scored_at AS lastScoredAt
           FROM customer_profiles
          WHERE ${whereParts.join(' AND ')}
          ORDER BY (segment_tag = 'opted_out') ASC, lead_score DESC, last_seen_at DESC
          LIMIT ${limit}`,
        params,
      );

      const [proposalRows] = await pool.execute(
        `SELECT id, proposal_key AS proposalKey, proposal_type AS proposalType,
                segment_tag AS segmentTag, title_ar AS titleAr, title_en AS titleEn,
                rationale_ar AS rationaleAr, suggested_offer_ar AS suggestedOfferAr,
                suggested_message_ar AS suggestedMessageAr,
                target_customer_count AS targetCustomerCount,
                target_percentage AS targetPercentage,
                estimated_conversion_pct AS estimatedConversionPct,
                occasion_code AS occasionCode, status,
                created_at AS createdAt, updated_at AS updatedAt
           FROM merchant_campaign_proposals
          WHERE merchant_id = ?
          ORDER BY FIELD(status, 'proposed', 'approved', 'launched', 'dismissed'), target_customer_count DESC, id DESC
          LIMIT 50`,
        [merchantId],
      );

      return {
        merchantId,
        totalScored: Number(agg.totalScored || 0),
        gradeCounts: {
          A: Number(agg.gradeA || 0),
          B: Number(agg.gradeB || 0),
          C: Number(agg.gradeC || 0),
          D: Number(agg.gradeD || 0),
        },
        avgResponseDelaySec: agg.avgDelay != null ? Number(agg.avgDelay) : null,
        vipAndPremiumCount: Number(agg.vipAndPremiumCount || 0),
        optedOutCount: Number(agg.optedOutCount || 0),
        segmentBreakdown: (Array.isArray(segRows) ? (segRows as any[]) : []).map((r) => ({
          segmentTag: String(r.segmentTag || 'new_lead'),
          count: Number(r.cnt || 0),
        })),
        purchasingPowerBreakdown: (Array.isArray(powRows) ? (powRows as any[]) : []).map((r) => ({
          purchasingPower: String(r.purchasingPower || 'mid'),
          count: Number(r.cnt || 0),
        })),
        leads: (Array.isArray(leadRows) ? (leadRows as any[]) : []).map((r) => ({
          id: Number(r.id),
          customerPhoneMasked: maskPhone(String(r.customerPhone || '')),
          displayName: r.displayName ? String(r.displayName) : null,
          leadScore: Number(r.leadScore || 0),
          leadGrade: String(r.leadGrade || 'C'),
          interestScore: Number(r.interestScore || 0),
          recencyScore: Number(r.recencyScore || 0),
          purchasePropensity: Number(r.purchasePropensity || 0),
          purchasingPower: String(r.purchasingPower || 'mid'),
          avgResponseDelaySec: r.avgResponseDelaySec != null ? Number(r.avgResponseDelaySec) : null,
          preferredContactHour: r.preferredContactHour != null ? Number(r.preferredContactHour) : null,
          primaryInterests: safeJsonArray(r.primaryInterestsJson),
          segmentTag: String(r.segmentTag || 'new_lead'),
          nextBestAction: r.nextBestAction ? String(r.nextBestAction) : null,
          totalSpent: Number(r.totalSpent || 0),
          verifiedPurchaseCount: Number(r.verifiedPurchaseCount || 0),
          lastSeenAt: r.lastSeenAt ?? null,
          lastScoredAt: r.lastScoredAt ?? null,
        })),
        proposals: (Array.isArray(proposalRows) ? (proposalRows as any[]) : []).map((p) => ({
          id: Number(p.id),
          proposalKey: String(p.proposalKey),
          proposalType: String(p.proposalType),
          segmentTag: String(p.segmentTag),
          titleAr: String(p.titleAr),
          titleEn: String(p.titleEn),
          rationaleAr: String(p.rationaleAr),
          suggestedOfferAr: String(p.suggestedOfferAr),
          suggestedMessageAr: String(p.suggestedMessageAr),
          targetCustomerCount: Number(p.targetCustomerCount || 0),
          targetPercentage: Number(p.targetPercentage || 0),
          estimatedConversionPct: Number(p.estimatedConversionPct || 0),
          occasionCode: p.occasionCode ? String(p.occasionCode) : null,
          status: String(p.status || 'proposed'),
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        })),
      };
    }),

  recalculate: protectedProcedure.mutation(async ({ ctx }) => {
    const merchantId = await resolveAuthorizedMerchantId(ctx.user.id);
    const decision = await reserveApiRateLimit({
      namespace: 'lead_intelligence_recalc',
      identity: String(merchantId),
      maxRequests: 10,
      windowMs: 3_600_000,
    });
    if (!decision.allowed) {
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Lead intelligence recalculation rate limit exceeded. Please try again later.',
      });
    }

    const scoringSummary = await refreshMerchantLeadScores(merchantId);
    const proposals = await generateMerchantCampaignProposals(merchantId);
    return {
      ...scoringSummary,
      proposalCount: proposals.length,
    };
  }),

  proposals: protectedProcedure.query(async ({ ctx }) => {
    const merchantId = await resolveAuthorizedMerchantId(ctx.user.id);
    const pool = await getPool();
    if (!pool) return [];
    const [rows] = await pool.execute(
      `SELECT id, proposal_key AS proposalKey, proposal_type AS proposalType,
              segment_tag AS segmentTag, title_ar AS titleAr, title_en AS titleEn,
              rationale_ar AS rationaleAr, suggested_offer_ar AS suggestedOfferAr,
              suggested_message_ar AS suggestedMessageAr,
              target_customer_count AS targetCustomerCount,
              target_percentage AS targetPercentage,
              estimated_conversion_pct AS estimatedConversionPct,
              occasion_code AS occasionCode, status,
              created_at AS createdAt, updated_at AS updatedAt
         FROM merchant_campaign_proposals
        WHERE merchant_id = ?
        ORDER BY FIELD(status, 'proposed', 'approved', 'launched', 'dismissed'), target_customer_count DESC, id DESC
        LIMIT 50`,
      [merchantId],
    );
    return Array.isArray(rows) ? rows : [];
  }),

  updateProposalStatus: protectedProcedure
    .input(updateProposalStatusInput)
    .mutation(async ({ ctx, input }) => {
      const merchantId = await resolveAuthorizedMerchantId(ctx.user.id);
      const pool = await getPool();
      if (!pool) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });
      }
      const [result] = await pool.execute(
        `UPDATE merchant_campaign_proposals
            SET status = ?
          WHERE id = ? AND merchant_id = ?`,
        [input.status, input.proposalId, merchantId],
      );
      if (Number((result as any)?.affectedRows || 0) === 0) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign proposal not found' });
      }
      return { success: true, proposalId: input.proposalId, status: input.status };
    }),
});
