import { createHash } from "node:crypto";
import { getPool } from "../db/connection";
import { getSalesSectorSettings } from "./sales-sector-settings";
import {
  marketScope,
  researchPublicMarket,
  type MarketFinding,
  type MarketScope,
} from "./market-research";
import { getEscalationChain } from "./smart-escalation";
import { normalizeCampaignPhone } from "../automation/campaign-guard";
import { sendMerchantWhatsApp } from "../channels/whatsapp/service";
import type { SendMerchantWhatsAppInput } from "../channels/whatsapp/types";
import { drizzle } from "drizzle-orm/mysql2";
import { readTeachingSource } from "../knowledge/whatsapp-teaching-source";
import { checkoutTransaction } from "./checkout-agreements";

const digest = (scope: MarketScope) =>
  createHash("sha256").update(JSON.stringify(scope)).digest("hex");
async function currentScope(merchant: number) {
  const { detail } = await getSalesSectorSettings(merchant);
  const scope = marketScope.safeParse({
    activity: detail?.activity,
    city: detail?.market?.city,
    country: detail?.market?.country,
  });
  return scope.success ? scope.data : null;
}
const dayAt = (tz: string) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: tz }).format(new Date());
const message = (recommendation: string) =>
  "اقتراح ساري اليوم: " +
  recommendation +
  " المصادر في لوحة المبيعات. ردّ على هذه الرسالة بـ «اعتمد» أو «ارفض» أو «عدّل» متبوعة بالنص المقترح.";
const key = (merchant: number, id: number) => `sales_market:${merchant}:${id}`;
export async function canSendMarketBrief(input: SendMerchantWhatsAppInput) {
  const id = input.marketBriefId,
    pool = await getPool();
  if (
    !id ||
    !pool ||
    input.kind !== "text" ||
    input.template ||
    input.mediaUrl ||
    input.idempotencyKey !== key(input.merchantId, id)
  )
    return false;
  const [rows] = await pool.execute<any[]>(
    `SELECT b.*,DATE_FORMAT(b.market_day,'%Y-%m-%d') day,m.timezone
    FROM sales_market_briefs b JOIN merchants m ON m.id=b.merchant_id WHERE b.id=? AND b.merchant_id=? AND m.status='active'`,
    [id, input.merchantId]
  );
  const r = rows[0],
    scope = await currentScope(input.merchantId);
  if (
    !r ||
    !scope ||
    digest(scope) !== r.scope_digest ||
    r.day !== dayAt(r.timezone || "Asia/Riyadh") ||
    r.state !== "ready" ||
    r.decision !== "proposed" ||
    r.notification_receipt ||
    input.text !== message(r.recommendation)
  )
    return false;
  const to = normalizeCampaignPhone(
    (await getEscalationChain(input.merchantId, false))[0]?.phone || ""
  );
  return Boolean(to && to === normalizeCampaignPhone(input.to));
}
export async function runMerchantMarketBrief(
  merchant: number,
  timezone: string
) {
  if (!process.env.SARI_GEMINI_RESEARCH_MODEL) return;
  const scope = await currentScope(merchant),
    pool = await getPool();
  if (!scope || !pool) return;
  const day = dayAt(timezone),
    scopeDigest = digest(scope);
  let created = true;
  try {
    await pool.execute(
      "INSERT INTO sales_market_briefs(merchant_id,market_day,scope_digest) VALUES(?,?,?)",
      [merchant, day, scopeDigest]
    );
  } catch (e) {
    if ((e as { code?: string }).code !== "ER_DUP_ENTRY") throw e;
    created = false;
  }
  if (created) {
    try {
      const findings = await researchPublicMarket(merchant, scope, day);
      const [losses] = await pool.execute<any[]>(
        `SELECT loss_reason AS lossReason,COUNT(*) n FROM conversations WHERE merchantId=? AND deal_stage='lost'
        AND loss_reason IS NOT NULL AND updatedAt>=UTC_TIMESTAMP()-INTERVAL 30 DAY GROUP BY loss_reason ORDER BY n DESC,loss_reason LIMIT 1`,
        [merchant]
      );
      const reason = losses[0]?.lossReason;
      const suggestion =
        reason === "price"
          ? "راجع سعر الباقة الأساسية وهامشها ثم اختبر عرضًا أقل تكلفة."
          : reason === "timing" || reason === "delivery"
            ? "راجع موعد التسليم قبل تقديم عرض الفترة المقبلة."
            : "راجع ملاءمة عرض أو هدية لهذه المناسبة وتحقق من الهامش والمخزون قبل تحديد الجمهور.";
      const localFinding = findings.find(f => f.statement.length <= 360);
      const lossCount = Number(losses[0]?.n || 0);
      const basis =
        lossCount && ["price", "timing", "delivery"].includes(reason)
          ? ` سجّل المتجر ${lossCount} فرصًا توقفت بسبب ${reason === "price" ? "السعر" : reason === "delivery" ? "التوصيل" : "التوقيت"} خلال ٣٠ يومًا.`
          : "";
      const recommendation = findings.length
        ? `${scope.city} — ${scope.activity}. ${localFinding?.statement ?? "راجع تفاصيل المناسبة الموثقة في اللوحة."}${basis} ${suggestion}`
        : null;
      await pool.execute(
        `UPDATE sales_market_briefs SET findings=?,recommendation=?,state=? WHERE merchant_id=? AND market_day=? AND scope_digest=? AND state='researching'`,
        [
          JSON.stringify(findings),
          recommendation,
          findings.length ? "ready" : "no_sources",
          merchant,
          day,
          scopeDigest,
        ]
      );
    } catch {
      await pool.execute(
        "UPDATE sales_market_briefs SET state='unavailable' WHERE merchant_id=? AND market_day=? AND state='researching'",
        [merchant, day]
      );
    }
  }
  if (!created)
    await pool.execute(
      "UPDATE sales_market_briefs SET state='unavailable' WHERE merchant_id=? AND market_day=? AND state='researching' AND created_at<UTC_TIMESTAMP()-INTERVAL 15 MINUTE",
      [merchant, day]
    );
  const [ready] = await pool.execute<any[]>(
    "SELECT id,recommendation FROM sales_market_briefs WHERE merchant_id=? AND market_day=? AND scope_digest=? AND state='ready' AND decision='proposed' AND notification_receipt IS NULL",
    [merchant, day, scopeDigest]
  );
  if (!ready.length) return;
  const to = normalizeCampaignPhone(
    (await getEscalationChain(merchant, false))[0]?.phone || ""
  );
  if (!to) return;
  const id = ready[0].id,
    input: SendMerchantWhatsAppInput = {
      merchantId: merchant,
      to,
      kind: "text",
      text: message(ready[0].recommendation),
      idempotencyKey: key(merchant, id),
      marketBriefId: id,
    };
  if (!(await canSendMarketBrief(input))) return;
  const sent = await sendMerchantWhatsApp(input);
  if (sent.accepted && sent.providerMessageId)
    await pool.execute(
      "UPDATE sales_market_briefs SET notification_receipt=? WHERE merchant_id=? AND id=? AND notification_receipt IS NULL",
      [sent.providerMessageId, merchant, id]
    );
}
export async function runDailyMarketBriefs() {
  if (!process.env.SARI_GEMINI_RESEARCH_MODEL) return;
  const pool = await getPool();
  if (!pool) return;
  let after = 0;
  for (;;) {
    const [rows] = await pool.execute<any[]>(
      `SELECT m.id,m.timezone FROM merchants m JOIN ai_sales_sector_settings s ON s.merchant_id=m.id
      WHERE m.id>? AND m.status='active' AND JSON_EXTRACT(s.sector_detail,'$.market') IS NOT NULL ORDER BY m.id LIMIT 100`,
      [after]
    );
    for (const row of rows) {
      after = row.id;
      try {
        await runMerchantMarketBrief(row.id, row.timezone || "Asia/Riyadh");
      } catch {
        console.warn("[MarketBrief] Unable to refresh merchant", row.id);
      }
    }
    if (rows.length < 100) break;
  }
}
export async function latestMarketBrief(merchant: number) {
  const pool = await getPool();
  if (!pool) throw Error("Market brief unavailable");
  const scope = await currentScope(merchant);
  if (!scope) return null;
  const [rows] = await pool.execute<any[]>(
    `SELECT id,DATE_FORMAT(market_day,'%Y-%m-%d') day,state,decision,decision_event,recommendation,merchant_note,findings,campaign_id
    FROM sales_market_briefs WHERE merchant_id=? AND scope_digest=? ORDER BY market_day DESC LIMIT 1`,
    [merchant, digest(scope)]
  );
  if (!rows.length) return null;
  const row = rows[0];
  const findings: MarketFinding[] =
    typeof row.findings === "string"
      ? JSON.parse(row.findings)
      : (row.findings ?? []);
  return {
    merchantId: merchant,
    id: Number(row.id),
    day: String(row.day),
    state: String(row.state),
    decision: String(row.decision),
    campaignId: row.campaign_id == null ? null : Number(row.campaign_id),
    revision: row.decision_event as string | null,
    recommendation: String(row.merchant_note ?? row.recommendation ?? ""),
    findings,
  };
}
/** The campaign editor supplies customer-facing copy and audience. Never use the merchant's internal research as ad copy. */
export async function draftApprovedBriefCampaign(
  merchant: number,
  briefId: number,
  input: {
    name: string;
    message: string;
    imageUrl?: string;
    targetAudience?: string;
    measureOffer?: boolean;
  }
) {
  const payload = [
    input.name,
    input.message,
    input.imageUrl || null,
    input.targetAudience || null,
  ];
  const request = createHash("sha256")
    .update(JSON.stringify(input.measureOffer ? [...payload,"market-trial.v1"] : payload))
    .digest("hex");
  return checkoutTransaction(async c => {
    const [rows] = await c.execute<any[]>(
      `SELECT b.*, DATE_FORMAT(b.market_day,'%Y-%m-%d') day, m.timezone, s.sector_detail
      FROM sales_market_briefs b JOIN merchants m ON m.id=b.merchant_id AND m.status='active'
      JOIN ai_sales_sector_settings s ON s.merchant_id=m.id WHERE b.id=? AND b.merchant_id=? FOR UPDATE`,
      [briefId, merchant]
    );
    const row = rows[0];
    if (!row || row.state !== "ready" || row.decision !== "approved")
      throw Error("Approved recommendation unavailable");
    if (row.campaign_id != null) {
      if (row.campaign_request !== request)
        throw Error("Recommendation already has a campaign");
      return Number(row.campaign_id);
    }
    const detail =
      typeof row.sector_detail === "string"
        ? JSON.parse(row.sector_detail)
        : row.sector_detail;
    const scope = marketScope.parse({
      activity: detail?.activity,
      city: detail?.market?.city,
      country: detail?.market?.country,
    });
    if (
      row.scope_digest !== digest(scope) ||
      row.day !== dayAt(row.timezone || "Asia/Riyadh")
    )
      throw Error("Recommendation expired");
    const [created] = await c.execute<any>(
      `INSERT INTO campaigns(merchantId,name,message,imageUrl,targetAudience,status,sentCount,totalRecipients,market_measurement)
      VALUES(?,?,?,?,?,'draft',0,0,?)`,
      [merchant, ...payload, Number(input.measureOffer === true)]
    );
    await c.execute(
      "UPDATE sales_market_briefs SET campaign_id=?,campaign_request=? WHERE id=? AND merchant_id=?",
      [created.insertId, request, briefId, merchant]
    );
    return Number(created.insertId);
  });
}

export async function decideMarketBrief(
  merchant: number,
  actor: number,
  id: number,
  decision: "approved" | "dismissed",
  revision: string | null = null
) {
  const pool = await getPool();
  if (!pool) throw Error("Market brief unavailable");
  const settings = await getSalesSectorSettings(merchant);
  const scope = marketScope.parse({
    activity: settings.detail?.activity,
    city: settings.detail?.market?.city,
    country: settings.detail?.market?.country,
  });
  const [owners] = await pool.execute<any[]>(
    "SELECT timezone FROM merchants WHERE id=? AND status='active'",
    [merchant]
  );
  if (!owners.length) throw Error("Merchant unavailable");
  const today = dayAt(owners[0].timezone || "Asia/Riyadh");
  const [updated] = await pool.execute<any>(
    `UPDATE sales_market_briefs b JOIN merchants m ON m.id=b.merchant_id AND m.status='active'
    JOIN ai_sales_sector_settings s ON s.merchant_id=b.merchant_id AND s.revision=?
    SET b.decision=?,b.decided_by=? WHERE b.id=? AND b.merchant_id=? AND b.scope_digest=? AND b.state='ready' AND b.decision='proposed'
    AND b.market_day=? AND b.decision_event <=> ?`,
    [
      settings.revision,
      decision,
      actor,
      id,
      merchant,
      digest(scope),
      today,
      revision,
    ]
  );
  if (updated.affectedRows !== 1) throw Error("Market brief changed");
  return { decision };
}

/** A WhatsApp decision only reviews the brief. Sending a campaign uses its own authorization. */
export async function reviewQuotedMarketBrief(
  merchant: number,
  text: string,
  quote: string
) {
  const pool = await getPool();
  if (!pool || !quote) return null;
  const [matches] = await pool.execute<any[]>(
    "SELECT id FROM sales_market_briefs WHERE merchant_id=? AND notification_receipt=? LIMIT 2",
    [merchant, quote]
  );
  if (matches.length !== 1) return null;
  const normalized = text.trim().replace(/[\u064b-\u065f]/g, "");
  const approved = /^(?:اعتمد|أعتمد|موافق|approve)$/i.test(normalized);
  const dismissed = /^(?:ارفض|أرفض|رفض|dismiss)$/i.test(normalized);
  const edit = /^(?:عدل|عدّل|edit)\s+([\s\S]{1,400})$/i
    .exec(normalized)?.[1]
    ?.trim();
  if (!approved && !dismissed && !edit)
    return "راجع الاقتراح في لوحة المبيعات أو رد كتابةً بكلمة «اعتمد» أو «ارفض» أو «عدّل» مع نصك.";
  const settings = await getSalesSectorSettings(merchant);
  const scope = marketScope.safeParse({
    activity: settings.detail?.activity,
    city: settings.detail?.market?.city,
    country: settings.detail?.market?.country,
  });
  if (!scope.success) return "تغير نطاق السوق. راجع الاقتراح الحالي في اللوحة.";
  const response = await checkoutTransaction(async conn => {
    const src = await readTeachingSource(
      merchant,
      text,
      drizzle(conn),
      true,
      quote,
      true
    );
    const recipient = normalizeCampaignPhone(
      (await getEscalationChain(merchant, false))[0]?.phone || ""
    );
    if (!recipient || recipient !== src.authorPhone)
      return "هذا الرقم غير مفوّض بالمراجعة.";
    const [rows] = await conn.execute<any[]>(
      `SELECT b.*,DATE_FORMAT(b.market_day,'%Y-%m-%d') day,m.timezone
      FROM sales_market_briefs b JOIN merchants m ON m.id=b.merchant_id
      JOIN ai_sales_sector_settings s ON s.merchant_id=m.id AND s.revision=?
      JOIN whatsapp_message_deliveries d ON d.merchant_id=b.merchant_id AND d.instance_id=? AND d.provider_message_id=b.notification_receipt
        AND d.idempotency_key=CONCAT('sales_market:',b.merchant_id,':',b.id) AND d.status IN ('sent','delivered','read')
      WHERE b.merchant_id=? AND b.id=? AND m.status='active' AND b.scope_digest=?
        AND JSON_UNQUOTE(JSON_EXTRACT(d.request_json,'$.to')) IN (?,?) FOR UPDATE`,
      [
        settings.revision,
        src.instanceId,
        merchant,
        matches[0].id,
        digest(scope.data),
        src.authorPhone,
        "+" + src.authorPhone,
      ]
    );
    const row = rows[0];
    if (
      !row ||
      row.day !== dayAt(row.timezone || "Asia/Riyadh") ||
      row.state !== "ready"
    )
      return "انتهت صلاحية هذا الاقتراح. راجع آخر اقتراح في اللوحة.";
    if (row.decision_event === src.eventKey)
      return "سُجّل قرارك في لوحة المبيعات.";
    if (row.decision !== "proposed")
      return "سبق تسجيل قرار لهذا الاقتراح في لوحة المبيعات.";
    // Approval is required after an edit even when the same recipient authored it.
    await conn.execute(
      "UPDATE sales_market_briefs SET decision=?,decision_event=?,merchant_note=COALESCE(?,merchant_note) WHERE id=? AND merchant_id=?",
      [
        edit ? "proposed" : approved ? "approved" : "dismissed",
        src.eventKey,
        edit ?? null,
        row.id,
        merchant,
      ]
    );
    return edit
      ? "حفظت تعديلك في اللوحة. ردّ على الاقتراح نفسه بكلمة «اعتمد» إذا اكتمل."
      : "سُجّل قرارك في لوحة المبيعات.";
  });
  return response;
}
