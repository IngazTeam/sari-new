import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolConnection } from "mysql2/promise";
import { getPool } from "../db/connection";
import { assertRuntimeSchema } from "../db/schema-readiness";
import {
  encryptSecret,
  decryptSecret,
  isEncryptedSecret,
} from "../security/secrets";
import { normalizeCampaignPhone } from "../automation/campaign-guard";
import { transitionOwnershipInTransaction } from "../ai/conversation-handoff";
import { destroySession } from "../ai/session-context";
import { readStoredUnderstanding } from "../ai/conversation-understanding";
import {
  buildByaanCrmRequest,
  parseByaanCrmReceipt,
  BYAAN_CRM_VERSION,
} from "./byaan-crm-contract";
import {
  createPinnedByaanHttpsAgent,
  normalizeByaanTenantDomain,
  buildByaanCanonicalRequest,
  signByaanRequest,
} from "./byaan-security";

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const decode = (value: any) =>
  typeof value === "string" ? JSON.parse(value) : value || {};
const instant = (value: any) =>
  new Date(
    value instanceof Date
      ? value
      : String(value).replace(" ", "T") +
          (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(String(value)) ? "" : "Z")
  ).toISOString();
const seal = (value: unknown) => {
  const sealed = encryptSecret(JSON.stringify(value));
  if (!isEncryptedSecret(sealed)) throw Error("crm_encryption_unavailable");
  return sealed;
};
export const bridgeSchema = z
  .object({
    binding_version: z.string().uuid(),
    enabled: z.boolean(),
    contract: z.literal(BYAAN_CRM_VERSION),
    configuration_id: z.string().uuid(),
    expected_revision: z.number().int().nonnegative(),
  })
  .strict();
export const commandSchema = z
  .object({
    command_id: z.string().uuid(),
    binding_version: z.string().uuid(),
    conversation_id: z.string().regex(/^conv_[1-9][0-9]{0,9}$/),
    action: z.enum(["takeover", "resume", "cancel_followup"]),
    expected_version: z.number().int().nonnegative(),
    last_message_id: z.number().int().nonnegative(),
    reviewed: z.literal(true),
    followup_id: z.number().int().positive().optional(),
    context_reference: z.string().uuid().optional(),
  })
  .strict();

export async function crmSchemaReady() {
  await assertRuntimeSchema("Byaan CRM bridge", [
    {table:'byaan_crm_purchase_results',columns:['result_id','binding_version','purchase_reference','revision','payload','anchor_message_id']},
    {
      table: "byaan_crm_bridges",
      columns: ["binding_version", "binding_hash", "start_message_id"],
    },
    { table: "byaan_crm_message_sources", columns: ["message_id", "purpose"] },
    { table: "byaan_crm_streams", columns: ["snapshot", "sequence"] },
    { table: "byaan_crm_commands", columns: ["request_hash", "result_json"] },
    {
      table: "byaan_crm_outbox",
      columns: ["payload", "claim_token"],
      uniqueIndexes: ["crm_outbox_source", "crm_outbox_sequence"],
    },
  ]);
  seal({ readiness: true });
}
async function transaction<T>(
  work: (db: PoolConnection) => Promise<T>
): Promise<T> {
  await crmSchemaReady();
  const pool = await getPool();
  if (!pool) throw Error("crm_storage_unavailable");
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const value = await work(db);
    await db.commit();
    return value;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}
async function connection(db: PoolConnection, merchantId: number) {
  const [merchants] = await db.execute<any[]>(
    "SELECT m.id FROM merchants m JOIN users u ON u.id=m.userId WHERE m.id=? AND m.status='active' AND u.account_status='active' FOR UPDATE",
    [merchantId]
  );
  if (!merchants.length) throw Error("crm_merchant_unavailable");
  const [rows] = await db.execute<any[]>(
    "SELECT * FROM byaan_connections WHERE merchant_id=? AND is_active=1 AND sync_status='active' AND verified_at IS NOT NULL FOR UPDATE",
    [merchantId]
  );
  const row = rows[0];
  if (!row) throw Error("crm_connection_unavailable");
  const secret = decryptSecret(row.webhook_secret);
  const domain = normalizeByaanTenantDomain(row.tenant_domain);
  if (
    !secret ||
    secret.length < 32 ||
    new URL(row.api_base_url).hostname !== domain
  )
    throw Error("crm_binding_invalid");
  return {
    ...row,
    secret,
    domain,
    digest: hash([row.id, merchantId, domain, row.api_base_url, secret]),
  };
}
async function active(
  db: PoolConnection,
  merchantId: number,
  version?: string
) {
  const source = await connection(db, merchantId);
  const [rows] = await db.execute<any[]>(
    "SELECT * FROM byaan_crm_bridges WHERE merchant_id=? FOR UPDATE",
    [merchantId]
  );
  const bridge = rows[0];
  if (
    !bridge?.enabled ||
    bridge.connection_id !== source.id ||
    bridge.binding_hash !== source.digest ||
    (version && bridge.binding_version !== version)
  )
    throw Error("crm_binding_changed");
  return { source, bridge };
}
export async function crmCapabilities(merchantId: number) {
  return transaction(async db => {
    await connection(db, merchantId);
    const [rows] = await db.execute<any[]>(
      "SELECT revision FROM byaan_crm_bridges WHERE merchant_id=?",
      [merchantId]
    );
    return {
      contract: BYAAN_CRM_VERSION,
      revision: rows[0]?.revision ?? 0,
      capabilities: {
        crm_conversations: true,
        crm_understanding: true,
        crm_commands: true,
        crm_consent_receipts: true,
        crm_followups: true,
        crm_context: true,
        crm_results: true,
        crm_replies: await (await import('./byaan-crm-reply')).crmReplyReady().then(() => true, () => false),
        channels: ["whatsapp"],
      },
    };
  });
}

/** Shared authenticated binding for CRM-owned operations; no merchant from a body. */
export async function withCrmBridge<T>(merchantId: number, binding: string, work: (db: PoolConnection, source: any) => Promise<T>): Promise<T> {
  return transaction(async db => { const {source}=await active(db,merchantId,binding); return work(db,source); });
}

export async function checkCrmReplyAuthority(merchantId:number,binding:string,data:Record<string,unknown>,deliver:CrmBridgeTransport=deliverCrmRequest){
  const source=await withCrmBridge(merchantId,binding,async(_db,source)=>source);
  const path='/api/sari/crm/reply-check',body=Buffer.from(JSON.stringify(data)),timestamp=String(Math.floor(Date.now()/1000)),deliveryId=randomUUID();
  const canonical=buildByaanCanonicalRequest({timestamp,deliveryId,method:'POST',path,tenantDomain:source.domain,rawBody:body,version:'2'});
  return deliver({url:`https://${source.domain}${path}`,body,headers:{'Content-Type':'application/json',Accept:'application/json',
    'X-Tenant-Domain':source.domain,'X-Sari-Timestamp':timestamp,'X-Sari-Delivery-Id':deliveryId,'X-Sari-Signature-Version':'2','X-Sari-Signature':signByaanRequest(canonical,source.secret)}});
}
export async function configureCrmBridge(merchantId: number, input: unknown) {
  const data = bridgeSchema.parse(input);
  return transaction(async db => {
    const source = await connection(db, merchantId);
    const [existing] = await db.execute<any[]>(
      "SELECT * FROM byaan_crm_bridges WHERE merchant_id=? FOR UPDATE",
      [merchantId]
    );
    const old = existing[0];
    const digest = hash(["configuration", source.digest, data]);
    const [receipts] = await db.execute<any[]>(
      "SELECT * FROM byaan_crm_commands WHERE merchant_id=? AND command_id=?",
      [merchantId, data.configuration_id]
    );
    if (receipts.length) {
      if (receipts[0].request_hash !== digest)
        throw Error("crm_configuration_conflict");
      return decode(receipts[0].result_json);
    }
    if ((old?.revision ?? 0) !== data.expected_revision)
      throw Error("crm_configuration_changed");
    if (
      !old ||
      old.binding_version !== data.binding_version ||
      old.binding_hash !== source.digest
    ) {
      const [messages] = await db.execute<any[]>(
        "SELECT COALESCE(MAX(m.id),0) AS cutoff FROM messages m JOIN conversations c ON c.id=m.conversationId WHERE c.merchantId=?",
        [merchantId]
      );
      await db.execute(
        `INSERT INTO byaan_crm_bridges (merchant_id,connection_id,binding_version,binding_hash,enabled,start_message_id)
        VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE connection_id=VALUES(connection_id),binding_version=VALUES(binding_version),
        binding_hash=VALUES(binding_hash),enabled=VALUES(enabled),start_message_id=VALUES(start_message_id),revision=revision+1,started_at=UTC_TIMESTAMP(3)`,
        [
          merchantId,
          source.id,
          data.binding_version,
          source.digest,
          Number(data.enabled),
          messages[0].cutoff,
        ]
      );
    } else
      await db.execute(
        "UPDATE byaan_crm_bridges SET enabled=?,revision=revision+1 WHERE merchant_id=?",
        [Number(data.enabled), merchantId]
      );
    // Retired payloads cannot be delivered to a replacement connection.
    await db.execute(
      "UPDATE byaan_crm_outbox SET status='retired',payload=NULL,claim_token=NULL WHERE merchant_id=? AND (binding_version<>? OR ?=0) AND status<>'delivered'",
      [merchantId, data.binding_version, Number(data.enabled)]
    );
    const result = {
      contract: BYAAN_CRM_VERSION,
      binding_version: data.binding_version,
      enabled: data.enabled,
      applied: true,
      revision: data.expected_revision + 1,
      configuration_id: data.configuration_id,
    };
    await db.execute(
      "INSERT INTO byaan_crm_commands (merchant_id,command_id,request_hash,result_json) VALUES (?,?,?,?)",
      [merchantId, data.configuration_id, digest, JSON.stringify(result)]
    );
    return result;
  });
}
async function emit(
  db: PoolConnection,
  bridge: any,
  stream: any,
  key: unknown,
  type: string,
  data: unknown,
  occurredAt = new Date().toISOString()
) {
  const sourceKey = hash([stream.conversation_id, key]);
  const [old] = await db.execute<any[]>(
    "SELECT id FROM byaan_crm_outbox WHERE merchant_id=? AND binding_version=? AND source_key=?",
    [bridge.merchant_id, bridge.binding_version, sourceKey]
  );
  if (old.length) return;
  const eventId = randomUUID();
  stream.sequence++;
  const event = {
    schema_version: BYAAN_CRM_VERSION,
    event_id: eventId,
    delivery_id: randomUUID(),
    binding_version: bridge.binding_version,
    merchant_id: String(bridge.merchant_id),
    conversation_id: `conv_${stream.conversation_id}`,
    sequence: stream.sequence,
    occurred_at: occurredAt,
    type,
    data,
  };
  // Validate before persistence. The worker will sign fresh delivery IDs for the same semantic event.
  buildByaanCrmRequest({
    event,
    tenantDomain: "validation.example.test",
    secret: "synthetic-validation-material-not-a-live-key",
    timestamp: String(Math.floor(Date.now() / 1000)),
  });
  await db.execute(
    "INSERT INTO byaan_crm_outbox (merchant_id,binding_version,conversation_id,sequence,event_id,source_key,payload) VALUES (?,?,?,?,?,?,?)",
    [
      bridge.merchant_id,
      bridge.binding_version,
      stream.conversation_id,
      stream.sequence,
      eventId,
      sourceKey,
      seal(event),
    ]
  );
}
export async function collectCrmConversation(
  merchantId: number,
  conversationId: number
) {
  return transaction(async db => {
    const { bridge } = await active(db, merchantId);
    await db.execute(
      "INSERT IGNORE INTO byaan_crm_streams (merchant_id,binding_version,conversation_id,last_message_id) VALUES (?,?,?,?)",
      [
        merchantId,
        bridge.binding_version,
        conversationId,
        bridge.start_message_id,
      ]
    );
    const [streams] = await db.execute<any[]>(
      "SELECT * FROM byaan_crm_streams WHERE merchant_id=? AND binding_version=? AND conversation_id=? FOR UPDATE",
      [merchantId, bridge.binding_version, conversationId]
    );
    const stream = streams[0],
      snapshot = decode(stream.snapshot);
    const [conversations] = await db.execute<any[]>(
      "SELECT * FROM conversations WHERE merchantId=? AND id=? FOR UPDATE",
      [merchantId, conversationId]
    );
    const c = conversations[0];
    if (!c && !snapshot.erased) {
      await db.execute(
        "UPDATE byaan_crm_outbox SET status='retired',payload=NULL,claim_token=NULL WHERE merchant_id=? AND conversation_id=? AND status<>'delivered'",
        [merchantId, conversationId]
      );
      await emit(db, bridge, stream, ["erased"], "conversation.redacted", {
        reason: "erased",
      });
      snapshot.erased = true;
    } else if (c) {
      const phone = normalizeCampaignPhone(c.customerPhone);
      if (!phone || /group_|@g\.us/.test(c.customerPhone)) return;
      const [messages] = await db.execute<any[]>(
        `SELECT m.*,s.purpose FROM messages m JOIN byaan_crm_message_sources s ON s.message_id=m.id
        WHERE s.merchant_id=? AND s.conversation_id=? AND m.conversationId=? AND m.id>? ORDER BY m.id LIMIT 50`,
        [merchantId, conversationId, conversationId, stream.last_message_id]
      );
      for (const m of messages) {
        stream.last_message_id = m.id;
        if (
          !m.content ||
          !["sales", "service"].includes(m.purpose) ||
          !["customer", "assistant", "merchant"].includes(m.sender_type)
        )
          continue;
        await emit(
          db,
          bridge,
          stream,
          ["message", m.id],
          "message.recorded",
          {
            message_id: `msg_${m.id}`,
            channel: "whatsapp",
            direction: m.direction === "incoming" ? "inbound" : "outbound",
            purpose: m.purpose,
            participant_type: "individual",
            text: String(m.content).slice(0, 10000),
            customer: { name: c.customerName || null, phone: `+${phone}` },
          },
          instant(m.createdAt)
        );
        stream.last_message_id = m.id;
      }
      if (stream.last_message_id > bridge.start_message_id) {
        if (snapshot.owner !== c.handoff_version) {
          await emit(
            db,
            bridge,
            stream,
            ["owner", c.handoff_version],
            "conversation.ownership_changed",
            {
              owner: c.human_takeover ? "human" : "sari",
              ownership_version: Number(c.handoff_version) + 1,
            }
          );
          snapshot.owner = c.handoff_version;
        }
        const [latest] = await db.execute<any[]>(
          "SELECT m.id FROM messages m JOIN byaan_crm_message_sources s ON s.message_id=m.id WHERE m.conversationId=? AND s.merchant_id=? AND m.direction='incoming' AND m.id<=? ORDER BY m.id DESC LIMIT 1",
          [conversationId, merchantId, stream.last_message_id]
        );
        if (latest[0] && snapshot.analysis !== latest[0].id) {
          try {
            const result = await readStoredUnderstanding(db, {
              merchantId,
              conversationId,
              customerPhone: c.customerPhone,
              incomingMessageId: latest[0].id,
            });
            if (result && result.analysis.confidence > 0) {
              const a = result.analysis;
              const steps: Record<string, string> = {
                answer: "answer",
                qualify: "qualify",
                compare: "compare",
                address_objection: "address_objection",
                review_offer: "review_offer",
                respect_decline: "respect_decline",
                resolve_issue: "resolve_issue",
                handoff: "handoff",
              };
              const evidence = a.evidence.map(p => ({
                message_id: `msg_${p.messageId}`,
                excerpt: p.excerpt,
              }));
              const [proofs] = await db.execute<any[]>(
                "SELECT message_id FROM byaan_crm_message_sources WHERE merchant_id=? AND conversation_id=? AND message_id IN (" +
                  a.evidence.map(() => "?").join(",") +
                  ")",
                [
                  merchantId,
                  conversationId,
                  ...a.evidence.map(p => p.messageId),
                ]
              );
              if (
                proofs.length === new Set(a.evidence.map(p => p.messageId)).size
              ) {
                const checkoutReference = a.targetProvider === 'byaan_checkout' && a.targetQuoteId
                  ? await (await import('../ai/byaan-checkout-agreements')).crmCheckoutReferenceForUnderstanding(db,
                      {merchantId,conversationId,customerPhone:c.customerPhone,incomingMessageId:latest[0].id}, a.targetQuoteId, c.handoff_version)
                  : null;
                await emit(
                  db,
                  bridge,
                  stream,
                  ["analysis", latest[0].id],
                  "understanding.ready",
                  {
                    analysis_id: `analysis_${latest[0].id}`,
                    message_id: `msg_${latest[0].id}`,
                    intent: a.intent,
                    next_step: steps[a.nextStep] || "qualify",
                    summary: a.summary,
                    confidence: a.confidence,
                    conditional: a.conditional,
                    ambiguous: a.ambiguous,
                    ...(checkoutReference ? {checkout_reference: checkoutReference} : {}),
                    evidence,
                  }
                );
                snapshot.analysis = latest[0].id;
              }
            }
          } catch {
            /* Changed/erased source evidence is not exported as advice. */
          }
        }
        const [followups] = await db.execute<any[]>(
          `SELECT f.*,d.state AS dispatch_state FROM sales_followups f JOIN byaan_crm_message_sources s ON s.message_id=f.anchor_message_id AND s.merchant_id=f.merchant_id
          LEFT JOIN sales_followup_dispatches d ON d.followup_id=f.id AND d.merchant_id=f.merchant_id
          WHERE f.merchant_id=? AND f.conversation_id=? AND f.anchor_message_id<=? AND f.id>? ORDER BY f.id LIMIT 50`,
          [
            merchantId,
            conversationId,
            stream.last_message_id,
            snapshot.followup_cursor || 0,
          ]
        );
        snapshot.followup_cursor =
          followups.length === 50 ? followups[49].id : 0;
        for (const f of followups) {
          const state = f.sent_at
            ? "completed"
            : f.cancelled_at
              ? "cancelled"
              : "scheduled";
          const due = state === "scheduled" ? instant(f.scheduled_at) : null;
          const outcome =
            f.sent_at || f.dispatch_state === "accepted"
              ? "accepted"
              : ["reserved", "unknown"].includes(f.dispatch_state)
                ? "unknown"
                : f.dispatch_state === "released" ||
                    (f.cancelled_at && !f.dispatch_state)
                  ? "rejected"
                  : undefined;
          await emit(
            db,
            bridge,
            stream,
            ["followup", f.id, state, due, outcome],
            "followup.changed",
            {
              followup_id: `followup_${f.id}`,
              state,
              due_at: due,
              message_id: `msg_${f.anchor_message_id}`,
              ...(outcome ? { delivery_outcome: outcome } : {}),
            }
          );
        }
        const [consents] = await db.execute<any[]>(
          "SELECT * FROM campaign_consent_state WHERE merchant_id=? AND customer_phone=? AND last_receipt_id IS NOT NULL AND last_decided_at>=?",
          [merchantId, phone, bridge.started_at]
        );
        if (consents[0]?.status === "withdrawn")
          await emit(
            db,
            bridge,
            stream,
            ["consent", consents[0].last_receipt_id],
            "consent.changed",
            {
              state: "revoked",
              channel: "whatsapp",
              receipt_id: String(consents[0].last_receipt_id),
            },
            instant(consents[0].last_decided_at)
          );
      }
    }
    await db.execute(
      "UPDATE byaan_crm_streams SET sequence=?,last_message_id=?,snapshot=?,updated_at=UTC_TIMESTAMP(3) WHERE merchant_id=? AND binding_version=? AND conversation_id=?",
      [
        stream.sequence,
        stream.last_message_id,
        JSON.stringify(snapshot),
        merchantId,
        bridge.binding_version,
        conversationId,
      ]
    );
  });
}

export async function executeCrmCommand(merchantId: number, input: unknown) {
  const data = commandSchema.parse(input),
    requestHash = hash(data),
    conversationId = Number(data.conversation_id.slice(5));
  const result = await transaction(async db => {
    await active(db, merchantId, data.binding_version);
    const [old] = await db.execute<any[]>(
      "SELECT * FROM byaan_crm_commands WHERE merchant_id=? AND command_id=?",
      [merchantId, data.command_id]
    );
    if (old[0]) {
      if (old[0].request_hash !== requestHash)
        throw Error("crm_command_conflict");
      return decode(old[0].result_json);
    }
    const [conversations] = await db.execute<any[]>(
      "SELECT * FROM conversations WHERE merchantId=? AND id=? FOR UPDATE",
      [merchantId, conversationId]
    );
    const c = conversations[0];
    if (!c || c.handoff_version + 1 !== data.expected_version)
      throw Error("crm_command_stale");
    const [last] = await db.execute<any[]>(
      "SELECT COALESCE(MAX(id),0) AS id FROM messages WHERE conversationId=?",
      [conversationId]
    );
    if (last[0].id !== data.last_message_id) throw Error("crm_command_stale");
    let version = data.expected_version;
    if (data.action === "cancel_followup") {
      if (!data.followup_id) throw Error("crm_command_invalid");
      const [rows] = await db.execute<any[]>(
        "SELECT * FROM sales_followups WHERE merchant_id=? AND conversation_id=? AND id=? FOR UPDATE",
        [merchantId, conversationId, data.followup_id]
      );
      if (!rows[0] || rows[0].sent_at || rows[0].processing_token)
        throw Error("crm_followup_unavailable");
      await db.execute(
        "UPDATE sales_followups SET cancelled_at=UTC_TIMESTAMP(),cancel_reason='crm_review' WHERE id=? AND merchant_id=?",
        [data.followup_id, merchantId]
      );
    } else {
      const result = await transitionOwnershipInTransaction(
        db,
        conversationId,
        {
          humanTakeover: data.action === "takeover" ? 1 : 0,
          agentHistory: JSON.stringify({
            permanentSilence: data.action === "takeover",
            byaanCrmContext:
              data.action === "resume" && data.context_reference
                ? {
                    reference: data.context_reference,
                    binding_version: data.binding_version,
                    version: data.expected_version,
                    anchor: data.last_message_id,
                  }
                : null,
          }),
        },
        {
          merchantId,
          expectedVersion: data.expected_version - 1,
          expectedLastMessageId: data.last_message_id,
        }
      );
      if (!result.changed) throw Error("crm_command_stale");
      version = result.version + 1;
    }
    const result = {
      applied: true,
      command_id: data.command_id,
      binding_version: data.binding_version,
      conversation_id: data.conversation_id,
      ownership_version: version,
      owner:
        data.action === "resume"
          ? "sari"
          : data.action === "takeover"
            ? "human"
            : c.human_takeover
              ? "human"
              : "sari",
    };
    await db.execute(
      "INSERT INTO byaan_crm_commands (merchant_id,command_id,request_hash,result_json) VALUES (?,?,?,?)",
      [merchantId, data.command_id, requestHash, JSON.stringify(result)]
    );
    return result;
  });
  if (data.action !== "cancel_followup")
    destroySession(merchantId, conversationId);
  return result;
}

export type CrmBridgeRequest = {
  url: string;
  body: Buffer;
  headers: Record<string, string>;
};
export type CrmBridgeTransport = (
  request: CrmBridgeRequest
) => Promise<{ status: number; data: any }>;
export const deliverCrmRequest: CrmBridgeTransport = async request => {
  const agent = await createPinnedByaanHttpsAgent(request.url);
  const axios = (await import("axios")).default;
  return axios.post(request.url, request.body, {
    headers: request.headers,
    httpsAgent: agent,
    proxy: false,
    maxRedirects: 0,
    timeout: 10000,
    maxBodyLength: 65536,
    maxContentLength: 65536,
    validateStatus: () => true,
  });
};
const crmPurchaseFact = z.object({state:z.enum(['paid','free','refunded','partially_refunded','partially_paid','unpaid','processing','review']),fulfilled:z.boolean(),goal_key:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const crmPurchaseResult = z.object({result_id:z.string().uuid(),purchase_reference:z.string().uuid(),revision:z.number().int().positive(),
  binding_version:z.string().uuid(),conversation_id:z.string().regex(/^conv_[1-9][0-9]{0,9}$/),fact:crmPurchaseFact,fact_hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

/** Byaan financial evidence is an immutable external receipt, never a native Sari payment/order. */
export async function acceptCrmPurchaseResult(merchantId:number,input:unknown) {
  const data=crmPurchaseResult.parse(input),conversationId=Number(data.conversation_id.slice(5));
  if(hash(data.fact)!==data.fact_hash)throw Error('crm_result_digest');
  const result=await transaction(async db=>{
    await active(db,merchantId,data.binding_version);
    const [conversations]=await db.execute<any[]>('SELECT id FROM conversations WHERE id=? AND merchantId=? FOR UPDATE',[conversationId,merchantId]);
    if(conversations.length!==1)throw Error('crm_result_conversation');
    const [duplicates]=await db.execute<any[]>('SELECT request_hash FROM byaan_crm_purchase_results WHERE merchant_id=? AND result_id=?',[merchantId,data.result_id]);
    if(duplicates.length) {
      if(duplicates[0].request_hash!==hash(data))throw Error('crm_result_conflict');
      return false;
    }
    const [previous]=await db.execute<any[]>('SELECT revision,conversation_id FROM byaan_crm_purchase_results WHERE merchant_id=? AND binding_version=? AND purchase_reference=? ORDER BY revision DESC LIMIT 1',
      [merchantId,data.binding_version,data.purchase_reference]);
    if(data.revision!==(Number(previous[0]?.revision??0)+1)||(previous.length&&previous[0].conversation_id!==conversationId))throw Error('crm_result_sequence');
    const [anchors]=await db.execute<any[]>('SELECT COALESCE(MAX(id),0) AS id FROM messages WHERE conversationId=?',[conversationId]);
    if(!anchors[0].id)throw Error('crm_result_anchor');
    await db.execute(`INSERT INTO byaan_crm_purchase_results (merchant_id,conversation_id,result_id,binding_version,purchase_reference,revision,fact_hash,request_hash,payload,anchor_message_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,[merchantId,conversationId,data.result_id,data.binding_version,data.purchase_reference,data.revision,data.fact_hash,hash(data),seal(data.fact),anchors[0].id]);
    // A queued answer based on the earlier financial state must be regenerated on a new customer turn.
    await db.execute('UPDATE conversations SET automation_after_message_id=GREATEST(automation_after_message_id,?) WHERE id=? AND merchantId=?',[anchors[0].id,conversationId,merchantId]);
    return true;
  });
  if(result)destroySession(merchantId,conversationId);
  if(result && (data.fact.state === 'paid' || data.fact.state === 'refunded')) {
    await projectCrmPurchaseResultToConversions(merchantId, conversationId, data.purchase_reference, data.fact.state)
      .catch(err => console.error('[ByaanCRM] Failed to project CRM purchase state to conversions:', { merchantId, conversationId, state: data.fact.state, err }));
  }
  return {applied:true,result_id:data.result_id,revision:data.revision,binding_version:data.binding_version,fact_hash:data.fact_hash};
}

async function projectCrmPurchaseResultToConversions(
  merchantId: number,
  conversationId: number,
  purchaseReference: string,
  state: 'paid' | 'refunded',
): Promise<void> {
  const pool = await getPool();
  if (!pool) return;
  const [convRows] = await pool.execute<any[]>(
    'SELECT customerPhone, customerName FROM conversations WHERE id = ? AND merchantId = ? LIMIT 1',
    [conversationId, merchantId],
  );
  const conv = Array.isArray(convRows) ? convRows[0] : undefined;
  if (!conv?.customerPhone) return;
  const phoneKey = String(conv.customerPhone).trim().slice(0, 20);
  const refKey = purchaseReference.slice(0, 100);
  if (state === 'refunded') {
    const [updated] = await pool.execute<any>(
      `UPDATE sari_conversions
          SET status = 'refunded'
        WHERE merchant_id = ? AND idempotency_key = ? AND source = 'byaan_crm' AND status = 'completed'`,
      [merchantId, refKey],
    );
    if (Number(updated?.affectedRows || 0) === 1) {
      await pool.execute(
        `UPDATE customer_profiles
            SET verified_purchase_count = GREATEST(COALESCE(verified_purchase_count, 0) - 1, 0),
                memory_version = COALESCE(memory_version, 0) + 1,
                last_seen_at = NOW()
          WHERE merchant_id = ? AND customer_phone = ?`,
        [merchantId, phoneKey],
      );
    }
    return;
  }
  const [inserted] = await pool.execute<any>(
    `INSERT IGNORE INTO sari_conversions
      (merchant_id, customer_phone, customer_name, action_type, external_ref, idempotency_key, source, status)
     VALUES (?, ?, ?, 'payment', ?, ?, 'byaan_crm', 'completed')`,
    [
      merchantId,
      phoneKey,
      conv.customerName ? String(conv.customerName).slice(0, 255) : null,
      refKey,
      refKey,
    ],
  );
  if (Number(inserted?.affectedRows || 0) === 1) {
    await pool.execute(
      `INSERT INTO customer_profiles (merchant_id, customer_phone, display_name, verified_purchase_count, memory_version)
       VALUES (?, ?, ?, 1, 1)
       ON DUPLICATE KEY UPDATE
         verified_purchase_count = COALESCE(verified_purchase_count, 0) + 1,
         memory_version = COALESCE(memory_version, 0) + 1,
         last_seen_at = NOW()`,
      [
        merchantId,
        phoneKey,
        conv.customerName ? String(conv.customerName).slice(0, 100) : null,
      ],
    );
  }
}

/**
 * Emits a durable `message.delivery_changed` event into `byaan_crm_outbox`
 * whenever an active Byaan CRM bridge is configured for the merchant.
 */
export async function emitCrmMessageDeliveryChanged(
  merchantId: number,
  conversationId: number,
  messageId: number | string,
  state: 'accepted' | 'delivered' | 'read' | 'failed',
): Promise<boolean> {
  if (!Number.isSafeInteger(merchantId) || merchantId <= 0 || !Number.isSafeInteger(conversationId) || conversationId <= 0) {
    return false;
  }
  const normalizedMsgId = typeof messageId === 'number' ? `msg_${messageId}` : String(messageId || '').trim();
  if (!normalizedMsgId) return false;
  try {
    return await transaction(async db => {
      const { bridge } = await active(db, merchantId);
      const [streams] = await db.execute<any[]>(
        'SELECT * FROM byaan_crm_streams WHERE merchant_id=? AND binding_version=? AND conversation_id=? FOR UPDATE',
        [merchantId, bridge.binding_version, conversationId],
      );
      if (!streams.length) return false;
      const stream = streams[0];
      await emit(
        db,
        bridge,
        stream,
        ['delivery', normalizedMsgId, state],
        'message.delivery_changed',
        { message_id: normalizedMsgId, state },
      );
      await db.execute(
        'UPDATE byaan_crm_streams SET sequence=?, updated_at=UTC_TIMESTAMP(3) WHERE merchant_id=? AND binding_version=? AND conversation_id=?',
        [stream.sequence, merchantId, bridge.binding_version, conversationId],
      );
      return true;
    });
  } catch (error) {
    if (error instanceof Error && ['crm_binding_changed', 'crm_connection_unavailable', 'crm_merchant_unavailable'].includes(error.message)) {
      return false;
    }
    return false;
  }
}

export async function readCrmPurchaseFacts(merchantId:number,conversationId:number,forgotten:number) {
  const pool=await getPool();if(!pool)throw Error('crm_result_storage');
  const [bridges]=await pool.execute<any[]>('SELECT binding_version FROM byaan_crm_bridges WHERE merchant_id=? AND enabled=1',[merchantId]);
  if(!bridges.length)return [];
  try { return await transaction(async db=>{
    await active(db,merchantId,bridges[0].binding_version);
    const [rows]=await db.execute<any[]>(`SELECT r.* FROM byaan_crm_purchase_results r WHERE r.merchant_id=? AND r.conversation_id=? AND r.binding_version=?
      AND r.anchor_message_id>? AND NOT EXISTS (SELECT 1 FROM byaan_crm_purchase_results n WHERE n.merchant_id=r.merchant_id AND n.binding_version=r.binding_version
        AND n.purchase_reference=r.purchase_reference AND n.revision>r.revision) ORDER BY r.id DESC LIMIT 5`,[merchantId,conversationId,bridges[0].binding_version,forgotten]);
    return rows.map(row=>({reference:row.purchase_reference,revision:row.revision,...crmPurchaseFact.parse(JSON.parse(decryptSecret(row.payload)))}));
  }); }catch(error){
    if(error instanceof Error && ['crm_binding_changed','crm_connection_unavailable','crm_merchant_unavailable'].includes(error.message))return [];
    // A broken receipt store cannot silently turn a confirmed purchase into an unknown one.
    throw error;
  }
}

export async function fetchCrmHandoffContext(
  merchantId: number,
  conversationId: number,
  reference: string,
  binding: string,
  ownershipVersion: number,
  deliver: CrmBridgeTransport = deliverCrmRequest
) {
  const { source } = await transaction(db => active(db, merchantId, binding));
  const data = {
    request_id: randomUUID(),
    binding_version: binding,
    merchant_id: String(merchantId),
    conversation_id: `conv_${conversationId}`,
    context_reference: reference,
    ownership_version: ownershipVersion,
  };
  const body = Buffer.from(JSON.stringify(data)),
    timestamp = String(Math.floor(Date.now() / 1000)),
    deliveryId = randomUUID(),
    path = "/api/sari/crm/context";
  const canonical = buildByaanCanonicalRequest({
    timestamp,
    deliveryId,
    method: "POST",
    path,
    tenantDomain: source.domain,
    rawBody: body,
    version: "2",
  });
  const response = await deliver({
    url: `https://${source.domain}${path}`,
    body,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Tenant-Domain": source.domain,
      "X-Sari-Timestamp": timestamp,
      "X-Sari-Delivery-Id": deliveryId,
      "X-Sari-Signature-Version": "2",
      "X-Sari-Signature": signByaanRequest(canonical, source.secret),
    },
  });
  if (
    response.status !== 200 ||
    Object.entries(data).some(([key, value]) => response.data?.[key] !== value)
  )
    throw Error("crm_context_unavailable");
  const { crmGoalSchema, crmContextProofSchema } =
    await import("./byaan-crm-context");
  const goal = crmGoalSchema.nullable().parse(response.data.context?.goal);
  const proof = crmContextProofSchema.parse({
    reference,
    binding_version: binding,
    conversation_id: conversationId,
    ownership_version: ownershipVersion,
    fingerprint: response.data.context?.fingerprint,
    valid_until: response.data.valid_until,
  });
  if (
    Date.parse(proof.valid_until) <= Date.now() ||
    Date.parse(proof.valid_until) > Date.now() + 180000
  )
    throw Error("crm_context_expired");
  await transaction(db => active(db, merchantId, binding));
  const goalKey = z.string().regex(/^[a-f0-9]{64}$/).nullable().parse(response.data.context?.goal_key ?? null);
  return { goal, proof, goalKey };
}

/** A linked CRM can stop a follow-up; neither side may infer a new consent or payment. */
export async function authorizeCrmFollowup(
  merchantId: number,
  followupId: number,
  deliver: CrmBridgeTransport = deliverCrmRequest,
  outcome?: "accepted" | "rejected" | "unknown"
): Promise<boolean> {
  const pool = await getPool();
  if (!pool) return false;
  // Only an installation without the bridge table retains the legacy path.
  // Once configured, a missing dependency must never authorize an external send.
  let configured: any[];
  try {
    [configured] = await pool.execute<any[]>(
      "SELECT enabled FROM byaan_crm_bridges WHERE merchant_id=?",
      [merchantId]
    );
  } catch (error: any) {
    return error?.code === "ER_NO_SUCH_TABLE";
  }
  if (!configured[0]?.enabled) return true;
  try {
    const { source, bridge } = await transaction(db => active(db, merchantId));
    const [rows] = await pool.execute<any[]>(
      "SELECT conversation_id,anchor_message_id FROM sales_followups WHERE merchant_id=? AND id=?",
      [merchantId, followupId]
    );
    if (!rows[0]?.anchor_message_id) return false;
    const [captured] = await pool.execute<any[]>(
      "SELECT message_id FROM byaan_crm_message_sources WHERE merchant_id=? AND conversation_id=? AND message_id=? AND message_id>?",
      [
        merchantId,
        rows[0].conversation_id,
        rows[0].anchor_message_id,
        bridge.start_message_id,
      ]
    );
    // The bridge does not take over old or unexported Sari conversations.
    // Their existing native final-send policy remains responsible for them.
    if (!captured.length) return true;
    const data = {
      request_id: randomUUID(),
      binding_version: bridge.binding_version,
      merchant_id: String(merchantId),
      conversation_id: `conv_${rows[0].conversation_id}`,
      message_id: `msg_${rows[0].anchor_message_id}`,
      followup_id: `followup_${followupId}`,
      ...(outcome ? { outcome } : {}),
    };
    const body = Buffer.from(JSON.stringify(data)),
      timestamp = String(Math.floor(Date.now() / 1000)),
      deliveryId = randomUUID(),
      path = "/api/sari/crm/followup-check";
    const canonical = buildByaanCanonicalRequest({
      timestamp,
      deliveryId,
      method: "POST",
      path,
      tenantDomain: source.domain,
      rawBody: body,
      version: "2",
    });
    const response = await deliver({
      url: `https://${source.domain}${path}`,
      body,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Tenant-Domain": source.domain,
        "X-Sari-Timestamp": timestamp,
        "X-Sari-Delivery-Id": deliveryId,
        "X-Sari-Signature-Version": "2",
        "X-Sari-Signature": signByaanRequest(canonical, source.secret),
      },
    });
    if (outcome)
      return (
        response.status === 200 &&
        response.data?.applied === true &&
        response.data.request_id === data.request_id
      );
    if (
      response.status !== 200 ||
      response.data?.allowed !== true ||
      Object.entries(data).some(([key, value]) => response.data[key] !== value)
    )
      return false;
    await transaction(db => active(db, merchantId, bridge.binding_version));
    return true;
  } catch {
    return false;
  }
}

export async function settleCrmFollowup(
  merchantId: number,
  followupId: number
): Promise<void> {
  try {
    const pool = await getPool();
    if (!pool) return;
    const [rows] = await pool.execute<any[]>(
      "SELECT state FROM sales_followup_dispatches WHERE merchant_id=? AND followup_id=?",
      [merchantId, followupId]
    );
    const state = rows[0]?.state;
    await authorizeCrmFollowup(
      merchantId,
      followupId,
      deliverCrmRequest,
      state === "accepted"
        ? "accepted"
        : !state || state === "released"
          ? "rejected"
          : "unknown"
    );
  } catch {
    /* A missing settlement never releases an uncertain shared reservation. */
  }
}

export async function runCrmOutboxBatch(
  deliver: CrmBridgeTransport = deliverCrmRequest
) {
  await crmSchemaReady();
  const pool = await getPool();
  if (!pool) return;
  const [targets] = await pool.execute<
    any[]
  >(`SELECT candidates.merchant_id,candidates.conversation_id FROM (
    SELECT s.merchant_id,s.conversation_id FROM byaan_crm_message_sources s JOIN byaan_crm_bridges b ON b.merchant_id=s.merchant_id AND b.enabled=1 WHERE s.message_id>b.start_message_id
    UNION SELECT t.merchant_id,t.conversation_id FROM byaan_crm_streams t JOIN byaan_crm_bridges b ON b.merchant_id=t.merchant_id AND b.binding_version=t.binding_version AND b.enabled=1 WHERE COALESCE(JSON_EXTRACT(t.snapshot,'$.erased'),false)=false
    ) candidates LEFT JOIN byaan_crm_bridges b ON b.merchant_id=candidates.merchant_id
    LEFT JOIN byaan_crm_streams t ON t.merchant_id=b.merchant_id AND t.binding_version=b.binding_version AND t.conversation_id=candidates.conversation_id
    ORDER BY COALESCE(t.updated_at,'1970-01-01') LIMIT 25`);
  for (const t of targets) {
    try {
      await collectCrmConversation(t.merchant_id, t.conversation_id);
    } catch {
      /* Fail closed; next batch retries from the durable cursor. */
    }
  }
  // Recover bounded primary-key claims. A table-wide UPDATE takes range locks
  // that can deadlock another worker collecting/claiming the same stream.
  const [expired] = await pool.execute<any[]>("SELECT id FROM byaan_crm_outbox WHERE status='sending' AND claimed_at<TIMESTAMPADD(MINUTE,-2,UTC_TIMESTAMP(3)) ORDER BY id LIMIT 25");
  for (const entry of expired) {
    await pool.execute("UPDATE byaan_crm_outbox SET status='pending',claim_token=NULL WHERE id=? AND status='sending' AND claimed_at<TIMESTAMPADD(MINUTE,-2,UTC_TIMESTAMP(3))", [entry.id]);
  }
  const [rows] = await pool.execute<
    any[]
  >(`SELECT o.* FROM byaan_crm_outbox o JOIN byaan_crm_bridges b ON b.merchant_id=o.merchant_id AND b.binding_version=o.binding_version AND b.enabled=1 WHERE o.status='pending' AND o.available_at<=UTC_TIMESTAMP(3)
    AND NOT EXISTS (SELECT 1 FROM byaan_crm_outbox p WHERE p.merchant_id=o.merchant_id AND p.binding_version=o.binding_version AND p.conversation_id=o.conversation_id AND p.sequence<o.sequence AND p.status NOT IN ('delivered','retired')) ORDER BY o.id LIMIT 25`);
  for (const row of rows) {
    const claim = randomUUID();
    const [claimed] = await pool.execute<any>(
      "UPDATE byaan_crm_outbox SET status='sending',claim_token=?,claimed_at=UTC_TIMESTAMP(3),attempts=LEAST(attempts+1,65535) WHERE id=? AND status='pending'",
      [claim, row.id]
    );
    if (claimed.affectedRows !== 1) continue;
    try {
      const { source } = await transaction(db =>
        active(db, row.merchant_id, row.binding_version)
      );
      if (!isEncryptedSecret(row.payload)) throw Error("crm_payload_invalid");
      const event = decode(decryptSecret(row.payload));
      event.delivery_id = randomUUID();
      const request = buildByaanCrmRequest({
        event,
        tenantDomain: source.domain,
        secret: source.secret,
        timestamp: String(Math.floor(Date.now() / 1000)),
      });
      const response = await deliver(request);
      if (response.status !== 202) throw Error("crm_delivery_rejected");
      const receipt = parseByaanCrmReceipt(response.data, row.event_id);
      await pool.execute(
        "UPDATE byaan_crm_outbox SET status='delivered',payload=NULL,receipt_state=?,claim_token=NULL,error_code=NULL WHERE id=? AND claim_token=? AND status='sending'",
        [receipt.state, row.id, claim]
      );
    } catch {
      await pool.execute(
        "UPDATE byaan_crm_outbox SET status='pending',claim_token=NULL,error_code='delivery_unconfirmed',available_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) WHERE id=? AND claim_token=? AND status='sending'",
        [Math.min(3600, 15 * 2 ** Math.min(row.attempts, 8)), row.id, claim]
      );
    }
  }
}
let timer: ReturnType<typeof setInterval> | undefined,
  running = false;
export function startCrmOutboxWorker() {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runCrmOutboxBatch();
      await (await import('./byaan-crm-reply')).runCrmReplyBatch();
    } catch {
      /* Schema/config not ready: remain disabled. */
    } finally {
      running = false;
    }
  }, 15000);
  timer.unref();
}
