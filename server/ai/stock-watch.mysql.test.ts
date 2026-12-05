import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPool, closeDb } from "../db/connection";
import {
  createDisposableMerchant,
  cleanupDisposableMerchants,
} from "../tests/helpers/disposable-merchant";
import {
  handleStockWatch,
  dispatchStockWatches,
  canDispatchStockWatch,
} from "./stock-watch";
import { sendMerchantWhatsApp } from "../channels/whatsapp/service";
vi.mock("../channels/whatsapp/service", () => ({
  sendMerchantWhatsApp: vi.fn(),
}));
const query = async (sql: string, args: any[]) =>
  (await (await getPool())!.execute<any>(sql, args))[0];
let owner: Awaited<ReturnType<typeof createDisposableMerchant>>,
  conv: number,
  product: number;
const phone = "966500000016",
  name = "عنبر اليوم";
const subscribe = "نبهني إذا توفر " + name;
const cancel = "ألغ تنبيه " + name;
async function message(content: string) {
  const msg = (
    await query(
      "INSERT INTO messages (conversationId,direction,messageType,content) VALUES (?,'incoming','text',?)",
      [conv, content]
    )
  ).insertId;
  return {
    merchantId: owner.merchantId,
    conversationId: conv,
    customerPhone: phone,
    incomingMessageId: msg,
  };
}
const action = (
  id: number,
  text: string,
  type: "subscribe" | "cancel" = "subscribe"
) => ({
  productName: name,
  action: type,
  evidence: { messageId: id, excerpt: text },
});
beforeEach(async () => {
  owner = await createDisposableMerchant("stock-watch");
  conv = (
    await query(
      "INSERT INTO conversations(merchantId,customerPhone) VALUES (?,?)",
      [owner.merchantId, phone]
    )
  ).insertId;
  product = (
    await query(
      "INSERT INTO products(merchantId,name,price,price_unit,stock) VALUES (?,?,9900,'minor',0)",
      [owner.merchantId, name]
    )
  ).insertId;
  vi.mocked(sendMerchantWhatsApp)
    .mockReset()
    .mockResolvedValue({
      accepted: true,
      duplicate: false,
      status: "sent",
      providerMessageId: "fixture-notice",
    });
});
afterEach(async () => cleanupDisposableMerchants([owner.userId]));
afterAll(closeDb);
it.skipIf(!process.env.DATABASE_URL)(
  "registers a single source-backed notification; repeated stock events use one receipt",
  async () => {
    const input = await message(subscribe);
    for (let i = 0; i < 2; i++)
      expect(
        await handleStockWatch(
          input,
          action(input.incomingMessageId, subscribe)
        )
      ).toContain("سجلت");
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).not.toHaveBeenCalled();
    await query("UPDATE products SET stock=1 WHERE id=?", [product]);
    await dispatchStockWatches();
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).toHaveBeenCalledTimes(1);
    const [watch] = await query(
      "SELECT state,provider_message_id FROM sales_stock_watches WHERE merchant_id=?",
      [owner.merchantId]
    );
    expect(watch).toMatchObject({
      state: "notified",
      provider_message_id: "fixture-notice",
    });
  }
);
it.skipIf(!process.env.DATABASE_URL)(
  "a question cannot subscribe, and cancellation revokes an already selected delivery",
  async () => {
    const question = "هل توفر " + name + "؟";
    const first = await message(question);
    await handleStockWatch(first, action(first.incomingMessageId, question));
    expect(
      await query("SELECT id FROM sales_stock_watches WHERE merchant_id=?", [
        owner.merchantId,
      ])
    ).toHaveLength(0);
    const sub = await message(subscribe);
    await handleStockWatch(sub, action(sub.incomingMessageId, subscribe));
    await query("UPDATE products SET stock=1 WHERE id=?", [product]);
    const [w] = await query(
      "SELECT id FROM sales_stock_watches WHERE merchant_id=?",
      [owner.merchantId]
    );
    const pending = {
      merchantId: owner.merchantId,
      kind: "text" as const,
      to: phone,
      text: `رجع ${name} للمخزون. تحب نراجع الخيار قبل الطلب؟`,
      stockWatchGuard: { id: w.id, source: sub.incomingMessageId },
      idempotencyKey: `stock_watch:${owner.merchantId}:${w.id}:${sub.incomingMessageId}`,
    };
    expect(await canDispatchStockWatch(pending)).toBe(true);
    expect(
      await canDispatchStockWatch({
        ...pending,
        merchantId: owner.merchantId + 1,
      })
    ).toBe(false);
    const stop = await message(cancel);
    await handleStockWatch(
      stop,
      action(stop.incomingMessageId, cancel, "cancel")
    );
    expect(await canDispatchStockWatch(pending)).toBe(false);
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).not.toHaveBeenCalled();
  }
);
it.skipIf(!process.env.DATABASE_URL)(
  "waits for an evening seat in the merchant timezone and leaves the seat for the booking flow",
  async () => {
    await query(
      "UPDATE products SET product_type='service',max_students=1,enrolled_count=1,course_start_date=UTC_DATE()+INTERVAL 5 DAY+INTERVAL 6 HOUR WHERE id=?",
      [product]
    );
    const text = "نبهني إذا توفر مقعد مسائي في " + name;
    const msg = await message(text);
    expect(
      await handleStockWatch(msg, action(msg.incomingMessageId, text))
    ).toContain("مساءً");
    await query("UPDATE products SET enrolled_count=0 WHERE id=?", [product]);
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).not.toHaveBeenCalled();
    await query(
      "UPDATE products SET course_start_date=UTC_DATE()+INTERVAL 5 DAY+INTERVAL 15 HOUR WHERE id=?",
      [product]
    );
    await dispatchStockWatches();
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendMerchantWhatsApp).mock.calls[0][0].text).toContain(
      "فيه مقعد متاح"
    );
    expect(
      (
        await query("SELECT enrolled_count FROM products WHERE id=?", [product])
      )[0].enrolled_count
    ).toBe(0);
  }
);
it.skipIf(!process.env.DATABASE_URL)(
  "checks the exact variant and suppresses the notice after a matching paid order",
  async () => {
    await query("UPDATE products SET has_variants=1 WHERE id=?", [product]);
    const variant = (
      await query(
        "INSERT INTO product_variants(merchant_id,product_id,name,price_unit,stock) VALUES(?,?,'كبير','minor',0)",
        [owner.merchantId, product]
      )
    ).insertId;
    await query(
      "INSERT INTO product_variants(merchant_id,product_id,name,price_unit,stock) VALUES(?,?,'صغير','minor',3)",
      [owner.merchantId, product]
    );
    const text = subscribe + " كبير",
      msg = await message(text);
    expect(
      await handleStockWatch(msg, {
        ...action(msg.incomingMessageId, text),
        variantName: "كبير",
      })
    ).toContain("سجلت");
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).not.toHaveBeenCalled();
    await query("UPDATE product_variants SET stock=1 WHERE id=?", [variant]);
    await query(
      "INSERT INTO orders(merchantId,customerPhone,customerName,items,totalAmount,payment_status) VALUES(?,?,'Fixture',?,9900,'paid')",
      [
        owner.merchantId,
        phone,
        JSON.stringify([{ productId: product, variantId: variant }]),
      ]
    );
    await dispatchStockWatches();
    expect(sendMerchantWhatsApp).not.toHaveBeenCalled();
  }
);
