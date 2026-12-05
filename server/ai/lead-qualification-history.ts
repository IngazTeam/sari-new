import { checkoutTransaction } from "./checkout-agreements";
import { readStoredUnderstanding } from "./conversation-understanding";
import { eligibleLeadGifts } from "../loyalty/sales-gifts";
import { z } from "zod";
import { defaultQualificationPolicy, fitReviewSchema, qualificationExpiry, type FitReview } from "../../shared/opportunity-qualification";

export const qualificationReviewInput = z
  .object({
    profileId: z.number().int().positive(),
    conversationId: z.number().int().positive(),
    sourceMessageId: z.number().int().positive(),
    opportunityName: z.string().trim().min(1).max(100),
    readiness: z
      .union([z.literal(25), z.literal(50), z.literal(75), z.literal(100)])
      .nullable(),
    expectedRevision: z.number().int().nonnegative(),
    fitReview: fitReviewSchema.optional(),
  })
  .strict();

export async function reviewLeadOpportunity(
  merchantId: number,
  actor: number,
  value: z.infer<typeof qualificationReviewInput>
) {
  const input = qualificationReviewInput.parse(value);
  return checkoutTransaction(async db => {
    const [profile] = await db.execute<any[]>(
      "SELECT customer_phone FROM customer_profiles WHERE merchant_id=? AND id=? FOR UPDATE",
      [merchantId, input.profileId]
    );
    if (!profile.length) throw Error("Lead unavailable");
    const source = await readStoredUnderstanding(
      db,
      {
        merchantId,
        conversationId: input.conversationId,
        incomingMessageId: input.sourceMessageId,
        customerPhone: profile[0].customer_phone,
      },
      true
    );
    if (
      !source?.analysis.qualification ||
      source.analysis.qualification.sourceMessageId !== input.sourceMessageId
    )
      throw Error("Qualification changed");
    if (input.fitReview?.some(item => !source.analysis.qualification?.productFit?.some(product =>
      product.productId === item.productId && product.criteria.some(criterion => criterion.kind === item.kind)))) {
      throw Error("Criterion outside this opportunity");
    }
    const identity = [merchantId, input.profileId, input.sourceMessageId];
    const [current] = await db.execute<any[]>(
      "SELECT revision FROM sales_opportunity_reviews WHERE merchant_id=? AND profile_id=? AND source_message_id=? FOR UPDATE",
      identity
    );
    if ((current[0]?.revision ?? 0) !== input.expectedRevision)
      throw Error("Review changed");
    await db.execute(
      `INSERT INTO sales_opportunity_reviews(merchant_id,profile_id,source_message_id,opportunity_name,readiness,actor_id,fit_review)
      VALUES(?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE opportunity_name=VALUES(opportunity_name),readiness=VALUES(readiness),
      actor_id=VALUES(actor_id),fit_review=IF(?,VALUES(fit_review),fit_review),revision=revision+1`,
      [...identity, input.opportunityName, input.readiness, actor, input.fitReview ? JSON.stringify(input.fitReview) : null, input.fitReview !== undefined]
    );
    return { revision: input.expectedRevision + 1 };
  });
}

export async function leadQualificationHistory(
  merchantId: number,
  profileId: number
) {
  return checkoutTransaction(async db => {
    const [profiles] = await db.execute<any[]>(
      "SELECT customer_phone FROM customer_profiles WHERE id=? AND merchant_id=?",
      [profileId, merchantId]
    );
    if (profiles.length !== 1) throw Error("Lead unavailable");
    const phone = profiles[0].customer_phone;
    const [rows] = await db.execute<any[]>(
      `SELECT u.conversation_id,u.incoming_message_id,m.createdAt,r.opportunity_name,r.readiness,r.revision,r.fit_review
      FROM ai_conversation_understanding u JOIN conversations c ON c.id=u.conversation_id AND c.merchantId=u.merchant_id
      JOIN customer_profiles p ON p.merchant_id=c.merchantId AND p.customer_phone=c.customerPhone
      JOIN messages m ON m.conversationId=c.id AND m.id=u.incoming_message_id AND m.direction='incoming'
      LEFT JOIN sales_opportunity_reviews r ON r.merchant_id=p.merchant_id AND r.profile_id=p.id AND r.source_message_id=m.id
      WHERE u.merchant_id=? AND p.id=? AND c.customerPhone=? AND c.human_takeover=0 AND c.handoff_version=u.ownership_version
        AND u.state='ready' AND u.incoming_message_id>GREATEST(c.automation_after_message_id,COALESCE(p.memory_forget_before_message_id,0))
        AND u.memory_cutoff=COALESCE(p.memory_forget_before_message_id,0) AND JSON_CONTAINS_PATH(u.result_json,'one','$.qualification')
      ORDER BY u.incoming_message_id DESC LIMIT 5`,
      [merchantId, profileId, phone]
    );
    const history = [];
    for (const row of rows) {
      const stored = await readStoredUnderstanding(
        db,
        {
          merchantId,
          conversationId: row.conversation_id,
          incomingMessageId: row.incoming_message_id,
          customerPhone: phone,
        },
        true
      );
      const score = stored?.analysis.qualification;
      if (
        !stored ||
        !score ||
        score.sourceMessageId !== row.incoming_message_id
      )
        throw Error("Lead qualification source changed");
      const fitReview: FitReview = row.fit_review == null ? [] : fitReviewSchema.parse(
        typeof row.fit_review === "string" ? JSON.parse(row.fit_review) : row.fit_review);
      history.push({
        conversationId: Number(row.conversation_id),
        recordedAt: new Date(row.createdAt).toISOString(),
        expiresAt: score.expiresAt ?? qualificationExpiry(new Date(row.createdAt).toISOString(), defaultQualificationPolicy.days),
        score,
        productIds: stored.analysis.productIds,
        review:
          row.revision == null
            ? null
            : {
                name: String(row.opportunity_name),
                readiness: row.readiness == null ? null : Number(row.readiness),
                revision: Number(row.revision),
                fitReview,
              },
        evidence: stored.analysis.evidence
          .filter(source => source.messageId === row.incoming_message_id)
          .map(source => source.excerpt),
      });
    }
    return {
      merchantId,
      profileId,
      history,
      gifts: await eligibleLeadGifts(db, merchantId, phone),
    };
  });
}
