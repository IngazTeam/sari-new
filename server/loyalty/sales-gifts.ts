import type { PoolConnection } from "mysql2/promise";
import { TRPCError } from "@trpc/server";
import { catalogVisibleSql } from "../integrations/catalog-scope";

const ownStock =
  "p.sallaProductId IS NULL AND p.lastSyncedAt IS NULL AND p.product_type='physical' AND p.has_variants=0 AND p.track_inventory=1 AND NOT EXISTS(SELECT 1 FROM zid_products z WHERE z.merchant_id=p.merchantId AND z.sari_product_id=p.id)";
const available = `p.isActive=1 AND p.status='active' AND p.price_unit='minor' AND p.stock>0 AND ${catalogVisibleSql("p")}`;
const unavailable = () =>
  new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "loyalty:reward_unavailable",
  });

/** Inventory and points are reserved in the owning loyalty transaction. External inventory is managed by its connector. */
export async function allocateLoyaltyGift(
  c: PoolConnection,
  merchant: number,
  redemption: number,
  product: number
) {
  const [rows] = await c.execute<any[]>(
    `SELECT p.id,p.currency,p.cost_price AS costPrice,(${ownStock}) local_stock,(${available}) available
    FROM products p WHERE p.id=? AND p.merchantId=? FOR UPDATE`,
    [product, merchant]
  );
  if (!rows[0]) throw unavailable();
  if (!rows[0].local_stock) return;
  if (!rows[0].available) throw unavailable();
  const [changed] = await c.execute<any>(
    "UPDATE products SET stock=stock-1 WHERE merchantId=? AND id=? AND stock>0",
    [merchant, product]
  );
  if (changed.affectedRows !== 1) throw unavailable();
  await c.execute(
    "INSERT INTO sales_gift_allocations(redemption_id,merchant_id,product_id,cost_minor,currency) VALUES(?,?,?,?,?)",
    [redemption, merchant, product, rows[0].costPrice, rows[0].currency]
  );
}
export async function settleLoyaltyGift(
  c: PoolConnection,
  merchant: number,
  redemption: number,
  status: string
) {
  if (!["used", "expired", "cancelled"].includes(status)) return;
  const [rows] = await c.execute<any[]>(
    "SELECT product_id FROM sales_gift_allocations WHERE merchant_id=? AND redemption_id=? AND state='allocated' FOR UPDATE",
    [merchant, redemption]
  );
  if (!rows.length) return;
  if (status !== "used") {
    const [updated] = await c.execute<any>(
      `UPDATE products p SET stock=stock+1 WHERE merchantId=? AND id=? AND ${ownStock}`,
      [merchant, rows[0].product_id]
    );
    if (updated.affectedRows !== 1) throw unavailable();
  }
  await c.execute(
    "UPDATE sales_gift_allocations SET state=? WHERE redemption_id=? AND merchant_id=?",
    [status === "used" ? "issued" : "released", redemption, merchant]
  );
}
/** Eligibility is a read. It never spends points or enrolls the buyer in outreach. */
export async function eligibleLeadGifts(
  c: PoolConnection,
  merchant: number,
  phone: string
) {
  const [rows] = await c.execute<any[]>(
    `SELECT r.id,r.title,r.title_ar,r.points_cost,p.cost_price AS costPrice,p.currency
    FROM loyalty_rewards r JOIN loyalty_settings s ON s.merchant_id=r.merchant_id AND s.is_enabled=1
    JOIN loyalty_points b ON b.merchant_id=r.merchant_id AND b.customer_phone=? AND b.total_points>=r.points_cost
    JOIN products p ON p.merchantId=r.merchant_id AND p.id=r.product_id
    WHERE r.merchant_id=? AND r.type IN ('gift','free_product') AND r.is_active=1 AND r.points_cost>0
      AND (r.valid_from IS NULL OR r.valid_from<=UTC_TIMESTAMP()) AND (r.valid_until IS NULL OR r.valid_until>UTC_TIMESTAMP())
      AND (r.max_redemptions IS NULL OR r.current_redemptions<r.max_redemptions) AND ${ownStock} AND ${available}
      AND NOT EXISTS(SELECT 1 FROM loyalty_redemptions d WHERE d.merchant_id=r.merchant_id AND d.customer_phone=b.customer_phone AND d.reward_id=r.id AND d.status IN ('pending','approved','used'))
    ORDER BY r.points_cost,r.id LIMIT 3`,
    [phone, merchant]
  );
  return rows.map(row => ({
    id: Number(row.id),
    name: String(row.title),
    nameAr: String(row.title_ar),
    points: Number(row.points_cost),
    costMinor: row.costPrice == null ? null : Number(row.costPrice),
    currency: String(row.currency),
  }));
}
