import {
  assertCheckoutIdentity,
  checkoutTransaction,
  type CheckoutIdentity,
} from "./checkout-agreements";
import type { ConversationUnderstanding } from "./conversation-understanding-context";
import { getPool } from "../db/connection";
import {
  getCampaignConsentStates,
  normalizeCampaignPhone,
} from "../automation/campaign-guard";
import { catalogVisibleSql } from "../integrations/catalog-scope";
import type { SendMerchantWhatsAppInput } from "../channels/whatsapp/types";
import { sendMerchantWhatsApp } from "../channels/whatsapp/service";

type Request = NonNullable<ConversationUnderstanding["stockWatch"]>;
const key = (merchant: number, watch: number, source: number) =>
  `stock_watch:${merchant}:${watch}:${source}`;
const productName = "COALESCE(NULLIF(p.nameAr,''),p.name)";
const visible = `p.isActive=1 AND p.status='active' AND p.price_unit='minor' AND ${catalogVisibleSql("p")}`;
const seat =
  "p.has_variants=0 AND p.max_students>0 AND p.enrolled_count>=0 AND p.course_start_date IS NOT NULL";
const openSeat =
  "p.registration_open=1 AND p.enrolled_count<p.max_students AND p.course_start_date>UTC_TIMESTAMP()";
const physical =
  "p.track_inventory=1 AND p.product_type='physical' AND p.max_students IS NULL";
type DayPart = "any" | "morning" | "evening";
function fitsTime(part: DayPart, epoch: number | null, timezone: string) {
  if (part === "any") return true;
  if (!epoch) return false;
  try {
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(epoch * 1000)
    );
    return part === "morning"
      ? hour >= 5 && hour < 12
      : hour >= 16 && hour < 24;
  } catch {
    return false;
  }
}
function notice(row: { name: string; watch_kind: string }) {
  return row.watch_kind === "seat"
    ? `فتح التسجيل في ${row.name} وفيه مقعد متاح الآن. تبي نراجع الموعد قبل الحجز؟`
    : `رجع ${row.name} للمخزون. تحب نراجع الخيار قبل الطلب؟`;
}

export async function handleStockWatch(
  input: CheckoutIdentity,
  request: Request
) {
  return checkoutTransaction(async c => {
    const { content } = await assertCheckoutIdentity(c, input);
    if (
      request.evidence.messageId !== input.incomingMessageId ||
      !content.includes(request.evidence.excerpt) ||
      !request.evidence.excerpt.includes(request.productName) ||
      (request.variantName &&
        !request.evidence.excerpt.includes(request.variantName)) ||
      !normalizeCampaignPhone(input.customerPhone)
    )
      return null;
    const text = content
      .normalize("NFKC")
      .replace(/[\u064b-\u065f]/g, "")
      .toLowerCase();
    if (
      request.action === "subscribe" &&
      (!/(?:نبهني|بلغني|خبرني|علمني|اشعرني|أشعرني|ارسل لي|أرسل لي|notify me|let me know|alert me)/i.test(
        text
      ) ||
        !/(?:توفر|يتوفر|يرجع|رجع|المخزون|مقعد|يفتح|فتح التسجيل|in stock|available|restock|seat)/i.test(
          text
        ) ||
        /(?:لا\s+(?:تنبهني|تبلغني|ترسل)|لا أريد|لا اريد|ما\s+(?:ابغى|أبغى|ابي|أبي)|don't|do not|cancel|[؟?])/.test(
          text
        ))
    ) {
      return "تبغى تنبيه واحد عند التوفر؟ اذكر اسم الخيار مع طلب التنبيه.";
    }
    const [items] = await c.execute<any[]>(
      `SELECT p.id,p.stock,p.has_variants,(${visible}) visible,(${physical}) physical,
      (${seat}) seat,(${openSeat}) open_seat,UNIX_TIMESTAMP(p.course_start_date) starts,mer.timezone
      FROM products p JOIN merchants mer ON mer.id=p.merchantId WHERE p.merchantId=? AND (p.name=? OR p.nameAr=?) ORDER BY p.id LIMIT 2 FOR SHARE`,
      [input.merchantId, request.productName, request.productName]
    );
    if (items.length !== 1)
      return "أي خيار تقصد بالضبط؟ أرسل اسمه كما يظهر في المتجر حتى أحدد التنبيه الصحيح.";
    const product = items[0];
    let variantKey = 0,
      stock = product.stock;
    if (request.variantName) {
      const [variants] = await c.execute<any[]>(
        `SELECT id,stock,is_active,price_unit FROM product_variants
        WHERE merchant_id=? AND product_id=? AND name=? ORDER BY id LIMIT 2 FOR SHARE`,
        [input.merchantId, product.id, request.variantName]
      );
      if (
        variants.length !== 1 ||
        (request.action === "subscribe" &&
          (!variants[0].is_active || !product.has_variants))
      )
        return "أي نسخة تقصد؟ أرسل اسم النسخة أو المقاس كما يظهر في المتجر.";
      variantKey = variants[0].id;
      stock = variants[0].stock;
    } else if (product.has_variants && request.action === "subscribe")
      return "أي مقاس أو نسخة تبي أتابع توفرها؟ اذكر اسم المنتج والنسخة.";
    const identity = [input.merchantId, input.conversationId, product.id];
    if (request.action === "cancel") {
      if (
        !/(?:الغ|ألغ|إلغ|لا تنبهني|لا ترسل|وقف|cancel|stop|do not|don.t)/i.test(
          text
        )
      )
        return null;
      await c.execute(
        `UPDATE sales_stock_watches SET state='cancelled',source_message_id=? WHERE merchant_id=? AND conversation_id=? AND product_id=?
        AND (?=0 OR variant_key=?) AND source_message_id<=?`,
        [
          input.incomingMessageId,
          ...identity,
          variantKey,
          variantKey,
          input.incomingMessageId,
        ]
      );
      return "أوقفت التنبيه المطلوب في هذه المحادثة.";
    }
    const label = [request.productName, request.variantName]
      .filter(Boolean)
      .join(" — ");
    if (!product.visible || (!product.seat && !product.physical))
      return "هذا الخيار يحتاج تأكيد التوفر من الفريق. تحب نراجع لك خيارًا متاحًا الآن؟";
    const morning = /صباح|morning/i.test(text),
      evening = /مساء|مسائي|evening/i.test(text);
    if (
      product.seat &&
      ((morning && evening) ||
        /(?:بعد الساعة|قبل الساعة|بين الساعة|after \d|before \d|السبت|الأحد|الاثنين|الثلاثاء|الأربعاء|الخميس|الجمعة)/i.test(
          text
        ))
    )
      return "أقدر أتابع هذه الدفعة للتوفر صباحًا أو مساءً. تحب أحدد لك موعدًا يناسب قيدك مع الفريق؟";
    const dayPart: DayPart =
      product.seat && evening
        ? "evening"
        : product.seat && morning
          ? "morning"
          : "any";
    const kind = product.seat ? "seat" : "stock";
    if (
      kind === "seat"
        ? product.open_seat &&
          fitsTime(dayPart, product.starts, product.timezone)
        : Number(stock) > 0
    )
      return `${label} متاح الآن. تحب نراجع تفاصيله؟`;
    const [prior] = await c.execute<any[]>(
      "SELECT state,day_part,watch_kind FROM sales_stock_watches WHERE merchant_id=? AND conversation_id=? AND product_id=? AND variant_key=? FOR UPDATE",
      [...identity, variantKey]
    );
    if (prior[0]?.state === "review")
      return "التنبيه السابق قيد المراجعة. تحب نراجع لك خيارًا متاحًا الآن؟";
    if (
      prior[0]?.state !== "waiting" ||
      prior[0].day_part !== dayPart ||
      prior[0].watch_kind !== kind
    ) {
      await c.execute(
        `INSERT INTO sales_stock_watches (merchant_id,conversation_id,product_id,variant_key,source_message_id,watch_kind,day_part) VALUES (?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE state='waiting',source_message_id=VALUES(source_message_id),watch_kind=VALUES(watch_kind),day_part=VALUES(day_part),provider_message_id=NULL`,
        [...identity, variantKey, input.incomingMessageId, kind, dayPart]
      );
    }
    return kind === "seat"
      ? `سجلت تنبيه توفر مقعد في ${label}${dayPart === "evening" ? " مساءً" : dayPart === "morning" ? " صباحًا" : ""}. أراجع التوفر معك قبل الحجز.`
      : `سجلت طلب تنبيه عند عودة ${label} للمخزون. تقدر تلغيه في هذه المحادثة.`;
  });
}

const due = `FROM sales_stock_watches w JOIN products p ON p.id=w.product_id AND p.merchantId=w.merchant_id
  JOIN merchants mer ON mer.id=w.merchant_id AND mer.status='active'
  JOIN conversations c ON c.id=w.conversation_id AND c.merchantId=w.merchant_id
  JOIN messages m ON m.id=w.source_message_id AND m.conversationId=c.id AND m.direction='incoming'
  LEFT JOIN product_variants v ON v.id=w.variant_key AND v.product_id=p.id AND v.merchant_id=w.merchant_id
  LEFT JOIN customer_profiles cp ON cp.merchant_id=w.merchant_id AND cp.customer_phone=c.customerPhone
  WHERE w.state='waiting' AND c.status='active' AND c.human_takeover=0 AND c.automation_after_message_id<w.source_message_id
  AND COALESCE(cp.memory_forget_before_message_id,0)<w.source_message_id AND ${visible}
  AND NOT EXISTS(SELECT 1 FROM campaign_optouts opt WHERE opt.merchant_id=w.merchant_id
    AND opt.customer_phone IN (c.customerPhone,CONCAT('+',c.customerPhone),TRIM(LEADING '+' FROM c.customerPhone)) AND opt.opted_out_at>=m.createdAt)
  AND ((w.watch_kind='seat' AND ${seat} AND ${openSeat}) OR (w.watch_kind='stock' AND ${physical} AND
    ((w.variant_key=0 AND p.has_variants=0 AND p.stock>0) OR (w.variant_key>0 AND p.has_variants=1 AND v.is_active=1 AND v.stock>0))))
  AND NOT EXISTS(SELECT 1 FROM orders o JOIN JSON_TABLE(IF(JSON_VALID(o.items),o.items,JSON_ARRAY()),'$[*]'
    COLUMNS(product_id INT PATH '$.productId' NULL ON ERROR,variant_id INT PATH '$.variantId' NULL ON ERROR)) item
    WHERE o.merchantId=w.merchant_id AND o.customerPhone IN (c.customerPhone,CONCAT('+',c.customerPhone),TRIM(LEADING '+' FROM c.customerPhone))
    AND o.createdAt>=m.createdAt AND o.payment_status='paid' AND o.status<>'cancelled' AND item.product_id=w.product_id AND (w.variant_key=0 OR item.variant_id=w.variant_key))`;
const fields = `w.id,w.merchant_id,w.source_message_id,c.customerPhone,w.watch_kind,w.day_part,mer.timezone,
  UNIX_TIMESTAMP(p.course_start_date) starts,CONCAT_WS(' — ',${productName},v.name) name`;

export async function canDispatchStockWatch(input: SendMerchantWhatsAppInput) {
  const g = input.stockWatchGuard;
  if (
    !g ||
    input.kind !== "text" ||
    input.mediaUrl ||
    input.template ||
    input.quotedMessageId ||
    input.idempotencyKey !== key(input.merchantId, g.id, g.source)
  )
    return false;
  const pool = await getPool();
  if (!pool) return false;
  const [rows] = await pool.execute<any[]>(
    `SELECT ${fields} ${due} AND w.id=? AND w.merchant_id=? AND w.source_message_id=?`,
    [g.id, input.merchantId, g.source]
  );
  const phone = normalizeCampaignPhone(input.to),
    row = rows[0];
  if (
    rows.length !== 1 ||
    !phone ||
    normalizeCampaignPhone(row.customerPhone) !== phone ||
    input.text !== notice(row) ||
    !fitsTime(row.day_part, row.starts, row.timezone)
  )
    return false;
  const states = await getCampaignConsentStates(input.merchantId, [phone]);
  return states.get(phone) !== "withdrawn";
}

export async function dispatchStockWatches() {
  const pool = await getPool();
  if (!pool) return;
  let after = 0;
  for (;;) {
    const [rows] = await pool.execute<any[]>(
      `SELECT ${fields} ${due} AND w.id>? ORDER BY w.id LIMIT 100`,
      [after]
    );
    for (const row of rows) {
      after = row.id;
      const input: SendMerchantWhatsAppInput = {
        merchantId: row.merchant_id,
        to: row.customerPhone,
        kind: "text",
        text: notice(row),
        idempotencyKey: key(row.merchant_id, row.id, row.source_message_id),
        stockWatchGuard: { id: row.id, source: row.source_message_id },
      };
      if (!(await canDispatchStockWatch(input))) continue;
      const result = await sendMerchantWhatsApp(input);
      if (result.status === "queued") {
        // Ambiguous carrier outcomes stay under review; never initiate a second send.
        await pool.execute(
          `UPDATE sales_stock_watches w JOIN whatsapp_message_deliveries d ON d.merchant_id=w.merchant_id
          SET w.state='review' WHERE w.id=? AND w.source_message_id=? AND w.state='waiting' AND d.idempotency_key=?
          AND d.status='queued' AND d.status_updated_at<UTC_TIMESTAMP()-INTERVAL 15 MINUTE`,
          [row.id, row.source_message_id, input.idempotencyKey]
        );
        continue;
      }
      if (result.errorCode === "stock_watch_suppressed") continue;
      const accepted = result.accepted && Boolean(result.providerMessageId);
      await pool.execute(
        "UPDATE sales_stock_watches SET state=?,provider_message_id=? WHERE id=? AND merchant_id=? AND source_message_id=? AND state='waiting'",
        [
          accepted ? "notified" : "review",
          result.providerMessageId ?? null,
          row.id,
          row.merchant_id,
          row.source_message_id,
        ]
      );
    }
    if (rows.length < 100) break;
  }
}
