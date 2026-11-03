import { z } from "zod";
import { getPool } from "../db/connection";

export const crmGoalSchema = z
  .object({ title: z.string().max(200), state: z.enum(["open", "closed"]) })
  .strict();
export const crmContextProofSchema = z
  .object({
    reference: z.string().uuid(),
    binding_version: z.string().uuid(),
    conversation_id: z.number().int().positive(),
    ownership_version: z.number().int().positive(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    valid_until: z.string().datetime({ offset: true }),
  })
  .strict();
export type CrmContextProof = z.infer<typeof crmContextProofSchema>;
const referenceSchema = z
  .object({
    reference: z.string().uuid(),
    binding_version: z.string().uuid(),
    version: z.number().int().positive(),
    anchor: z.number().int().positive(),
  })
  .strict();

async function reference(merchantId: number, conversationId: number) {
  const pool = await getPool();
  if (!pool) throw Error("crm_context_storage_unavailable");
  const [rows] = await pool.execute<any[]>(
    `SELECT c.agent_history,c.handoff_version,c.human_takeover,
    COALESCE(p.memory_forget_before_message_id,0) AS forgotten FROM conversations c
    LEFT JOIN customer_profiles p ON p.merchant_id=c.merchantId AND p.customer_phone=c.customerPhone
    WHERE c.merchantId=? AND c.id=? AND c.customerPhone NOT LIKE 'group_%' AND c.customerPhone NOT LIKE '%@g.us'`,
    [merchantId, conversationId]
  );
  if (!rows.length) return null;
  let history = rows[0].agent_history;
  if (typeof history === "string") {
    try {
      history = JSON.parse(history);
    } catch {
      if (history.includes("byaanCrmContext"))
        throw Error("crm_context_invalid");
      return null;
    }
  }
  if (!history?.byaanCrmContext) return null;
  const ref = referenceSchema.parse(history.byaanCrmContext);
  if (
    rows[0].human_takeover ||
    ref.version !== rows[0].handoff_version ||
    ref.anchor <= rows[0].forgotten
  )
    return null;
  return ref;
}

/** Live, minimal CRM context; no customer phone, notes, learner history, prices or financial details. */
export async function readCrmHandoffContext(
  merchantId: number,
  conversationId: number
) {
  const ref = await reference(merchantId, conversationId);
  if (!ref) return null;
  const { fetchCrmHandoffContext } = await import("./byaan-crm-bridge");
  const result = await fetchCrmHandoffContext(
    merchantId,
    conversationId,
    ref.reference,
    ref.binding_version,
    ref.version + 1
  );
  const current = await reference(merchantId, conversationId);
  if (JSON.stringify(current) !== JSON.stringify(ref))
    throw Error("crm_context_changed");
  return result;
}

/** Called before acquiring SQL locks, again at the final channel boundary. */
export async function validateCrmReplyContext(
  merchantId: number,
  conversationId: number,
  proof?: CrmContextProof
): Promise<boolean> {
  try {
    const current = await readCrmHandoffContext(merchantId, conversationId);
    if (!current) return !proof;
    const parsed = crmContextProofSchema.safeParse(proof);
    return (
      parsed.success &&
      Date.parse(parsed.data.valid_until) > Date.now() &&
      parsed.data.reference === current.proof.reference &&
      parsed.data.binding_version === current.proof.binding_version &&
      parsed.data.conversation_id === conversationId &&
      parsed.data.ownership_version === current.proof.ownership_version &&
      parsed.data.fingerprint === current.proof.fingerprint
    );
  } catch {
    return false;
  }
}
