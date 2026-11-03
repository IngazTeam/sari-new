import { sql } from "drizzle-orm";
import { assertRuntimeSchema } from "../db/schema-readiness";

/** Only trusted individual business handlers opt in. History imports, OTP and groups never call this path. */
export async function markCrmMessage(
  tx: { execute: (query: any) => Promise<any> },
  messageId: number,
  conversationId: number,
  purpose?: "sales" | "service"
) {
  if (!purpose) return;
  // The optional bridge cannot break existing message delivery before its migration is installed.
  try {
    await assertRuntimeSchema("Byaan CRM message capture", [
      {
        table: "byaan_crm_message_sources",
        columns: ["message_id", "purpose"],
      },
      { table: "byaan_crm_bridges", columns: ["enabled", "start_message_id"] },
    ]);
  } catch {
    return;
  }
  await tx.execute(sql`INSERT INTO byaan_crm_message_sources (message_id,merchant_id,conversation_id,purpose)
    SELECT ${messageId},c.merchantId,c.id,${purpose} FROM conversations c JOIN byaan_crm_bridges b ON b.merchant_id=c.merchantId
    WHERE c.id=${conversationId} AND b.enabled=1 AND ${messageId}>b.start_message_id
      AND c.customerPhone NOT LIKE '%@g.us' AND c.customerPhone NOT LIKE 'group_%'
      AND EXISTS(SELECT 1 FROM messages m WHERE m.id=${messageId} AND m.conversationId=c.id)
    ON DUPLICATE KEY UPDATE message_id=message_id`);
}
