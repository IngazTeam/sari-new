import { z } from "zod";

export const fitCriterion = z.enum([
  "budget",
  "compatibility",
  "destination",
  "timing",
  "rights",
]);
export type FitCriterion = z.infer<typeof fitCriterion>;
export const fitStatus = z.enum(["met", "unmet", "unknown"]);
export const qualificationPolicy = z
  .object({
    days: z.number().int().min(1).max(365),
    required: z
      .array(fitCriterion)
      .max(5)
      .refine(keys => new Set(keys).size === keys.length),
  })
  .strict();
export type QualificationPolicy = z.infer<typeof qualificationPolicy>;
export const defaultQualificationPolicy: QualificationPolicy = {
  days: 30,
  required: [],
};

export const productFitSnapshot = z
  .object({
    productId: z.number().int().positive(),
    name: z.string().max(255),
    priceEvidence: z
      .object({
        currency: z.enum(["SAR", "USD", "AED"]),
        unitMinor: z.number().int().positive(),
        ceilingMinor: z.number().int().positive(),
      })
      .strict()
      .optional(),
    criteria: z
      .array(z.object({ kind: fitCriterion, status: fitStatus }).strict())
      .min(1)
      .max(5),
  })
  .strict();
export const fitReviewSchema = z
  .array(
    z
      .object({
        productId: z.number().int().positive(),
        kind: fitCriterion.exclude(["budget"]),
        status: fitStatus.exclude(["unknown"]),
        note: z.string().trim().min(1).max(240),
      })
      .strict()
  )
  .max(48)
  .refine(
    rows =>
      new Set(rows.map(r => [r.productId, r.kind].join("/"))).size ===
      rows.length
  );
export type FitReview = z.infer<typeof fitReviewSchema>;
export function qualificationExpiry(observedAt: string, days: number) {
  return new Date(Date.parse(observedAt) + days * 86_400_000).toISOString();
}
