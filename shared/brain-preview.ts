import { z } from "zod";
import { previewReplySource } from "./test-sari-workspace";

export const brainPreviewInput = z
  .object({
    question: z.string().trim().min(1).max(500),
  })
  .strict();

export const brainPreviewResult = z.object({
  success: z.literal(true),
  question: z.string().min(1).max(500),
  answer: z.string().trim().min(1).max(5000),
  source: previewReplySource,
});
export type BrainPreviewResult = z.infer<typeof brainPreviewResult>;
