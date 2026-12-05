import { createHash } from "node:crypto";
import { getPool } from "../db/connection";
import { currentInboundExecution } from "../messaging/inbound-context";
import { quotedEscalationMessageId } from "../ai/escalation-relay";

export const voiceDigest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const mediaLocation = (md: any) =>
  md?.downloadUrl ||
  md?.fileMessageData?.downloadUrl ||
  md?.fileMessage?.downloadUrl;
/** Only the transcription worker can create this record; provider webhook fields never grant it. */
export async function captureMerchantVoiceTranscript(
  merchant: number,
  rawUrl: string,
  bytes: Buffer,
  text: string
) {
  const job = currentInboundExecution(),
    pool = await getPool();
  if (
    !pool ||
    !job ||
    job.merchantId !== merchant ||
    !text.trim() ||
    text.length > 1600 ||
    !bytes.length
  )
    return;
  await job.assertOwned();
  const [records] = await pool.execute<any[]>(
    "SELECT payload_json FROM whatsapp_inbound_jobs WHERE id=? AND merchant_id=? AND instance_id=? AND event_key=?",
    [job.id, merchant, job.instanceId, job.eventKey]
  );
  const payload = records[0]?.payload_json,
    p = typeof payload === "string" ? JSON.parse(payload) : payload;
  const quote = quotedEscalationMessageId(p);
  if (
    !quote ||
    !["audioMessage", "voiceMessage"].includes(p?.messageData?.typeMessage) ||
    mediaLocation(p.messageData) !== rawUrl
  )
    return;
  const [receipts] = await pool.execute<any[]>(
    `SELECT id FROM whatsapp_message_deliveries WHERE merchant_id=? AND instance_id=? AND provider_message_id=?
    AND direction='outgoing' AND status IN ('sent','delivered','read') AND (idempotency_key LIKE 'onboarding!_question:%' ESCAPE '!' OR idempotency_key LIKE 'sales!_market:%' ESCAPE '!')`,
    [merchant, job.instanceId, quote]
  );
  if (receipts.length !== 1) return;
  const proof = {
    eventKey: job.eventKey,
    quote,
    media: voiceDigest(rawUrl),
    audio: voiceDigest(bytes),
    text,
  };
  await pool.execute(
    `UPDATE whatsapp_inbound_jobs SET merchant_voice_proof=? WHERE id=? AND event_key=? AND status='running' AND lease_token=?
    AND lease_until>UTC_TIMESTAMP(3) AND merchant_voice_proof IS NULL`,
    [JSON.stringify(proof), job.id, job.eventKey, job.token]
  );
}
export function verifiedMerchantVoice(
  raw: any,
  payload: any,
  eventKey: string
) {
  if (
    !raw ||
    !["audioMessage", "voiceMessage"].includes(
      payload?.messageData?.typeMessage
    )
  )
    return null;
  const proof = typeof raw === "string" ? JSON.parse(raw) : raw;
  const quote = quotedEscalationMessageId(payload);
  if (
    !quote ||
    proof.quote !== quote ||
    proof.eventKey !== eventKey ||
    !/^[a-f0-9]{64}$/.test(proof.audio) ||
    !/^[a-f0-9]{64}$/.test(proof.media) ||
    typeof proof.text !== "string" ||
    !proof.text.trim() ||
    proof.text.length > 1600
  )
    return null;
  const url = mediaLocation(payload.messageData);
  if (
    typeof url === "string"
      ? voiceDigest(url) !== proof.media
      : payload.knowledgeEvidenceVersion !== 1
  )
    return null;
  return {
    text: proof.text as string,
    digest: voiceDigest(
      JSON.stringify([
        proof.eventKey,
        proof.quote,
        proof.media,
        proof.audio,
        proof.text,
      ])
    ),
  };
}
