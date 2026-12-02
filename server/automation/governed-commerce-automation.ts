import { z } from 'zod';
import { getPool } from '../db/connection';
import { hasActiveCampaignConsent, normalizeCampaignPhone } from './campaign-guard';
import { enqueueCampaignDeliveries } from './campaign-delivery-outbox';
import { campaignDefinitionKey } from '../campaign-definition';
import { readLockedMarginPolicy } from '../ai/checkout-margin-policy';
import { calculateCheckoutMargin } from '../../shared/checkout-margin';
import { requireMinor } from '../../shared/product-money';

export const abandonedCartPolicySchema = z.object({
  enabled: z.boolean(),
  discountCode: z.string().trim().min(1).max(50).optional(),
  discountPercent: z.number().int().min(1).max(50).optional(),
  delayMinutes: z.number().int().min(15).max(10080).optional(),
}).strict();

export const deliveredReviewPolicySchema = z.object({
  enabled: z.boolean(),
}).strict();

export type GovernedAbandonedCartPolicy = z.infer<typeof abandonedCartPolicySchema>;
export type GovernedDeliveredReviewPolicy = z.infer<typeof deliveredReviewPolicySchema>;

export type GovernedAutomationScheduleResult =
  | { scheduled: true; campaignId: number; queued: number }
  | {
    scheduled: false;
    reason:
      | 'policy_disabled'
      | 'not_found'
      | 'already_processed'
      | 'order_not_delivered'
      | 'invalid_phone'
      | 'consent_missing'
      | 'margin_blocked'
      | 'storage_unavailable';
  };

/**
 * Schedules a governed, opt-in abandoned-cart nudge strictly through
 * `campaign_delivery_outbox`, verifying `campaign_consent_state` and enforcing
 * `checkout-margin-policy` on any recovery discount.
 */
export async function scheduleGovernedAbandonedCartNudge(input: {
  merchantId: number;
  cartId: number;
  policy: GovernedAbandonedCartPolicy;
}): Promise<GovernedAutomationScheduleResult> {
  z.number().int().positive().parse(input.merchantId);
  z.number().int().positive().parse(input.cartId);
  const policy = abandonedCartPolicySchema.parse(input.policy);
  if (!policy.enabled) {
    return { scheduled: false, reason: 'policy_disabled' };
  }

  const pool = await getPool();
  if (!pool) return { scheduled: false, reason: 'storage_unavailable' };

  const [cartRows] = await pool.execute<any[]>(
    `SELECT id, merchantId, customerPhone, customerName, items, totalAmount, reminderSent, recovered
       FROM abandoned_carts
      WHERE id = ? AND merchantId = ?
      LIMIT 1`,
    [input.cartId, input.merchantId],
  );
  const cart = Array.isArray(cartRows) ? cartRows[0] : undefined;
  if (!cart) return { scheduled: false, reason: 'not_found' };
  if (Number(cart.reminderSent) === 1 || Number(cart.recovered) === 1) {
    return { scheduled: false, reason: 'already_processed' };
  }

  const phone = normalizeCampaignPhone(String(cart.customerPhone || ''));
  if (!phone) return { scheduled: false, reason: 'invalid_phone' };

  const consented = await hasActiveCampaignConsent(input.merchantId, phone);
  if (!consented) return { scheduled: false, reason: 'consent_missing' };

  // Validate recovery discount (both percent & coupon-only offers) against merchant margin policy before queuing
  let effectiveDiscountPercent = policy.discountPercent ?? 0;
  let effectiveDiscountFixedMinor = 0;
  if (policy.discountCode && effectiveDiscountPercent === 0) {
    const [couponRows] = await pool.execute<any[]>(
      `SELECT type, value FROM discount_codes WHERE merchantId = ? AND code = ? AND isActive = 1 LIMIT 1`,
      [input.merchantId, policy.discountCode],
    );
    const coupon = Array.isArray(couponRows) ? couponRows[0] : undefined;
    if (!coupon) {
      return { scheduled: false, reason: 'margin_blocked' };
    }
    if (String(coupon.type) === 'percentage') {
      effectiveDiscountPercent = Math.max(0, Math.min(100, Number(coupon.value || 0)));
    } else {
      effectiveDiscountFixedMinor = Math.max(0, Math.round(Number(coupon.value || 0) * 100));
    }
  }

  if (effectiveDiscountPercent > 0 || effectiveDiscountFixedMinor > 0) {
    const connection = await pool.getConnection();
    try {
      const marginPolicy = await readLockedMarginPolicy(connection, input.merchantId);
      if (marginPolicy.policy.enabled) {
        const parsedItems = typeof cart.items === 'string' ? JSON.parse(cart.items) : (cart.items || []);
        let subtotalMinor = 0;
        let costMinor = 0;
        let costMissing = !Array.isArray(parsedItems) || parsedItems.length === 0;
        if (!costMissing) {
          for (const item of parsedItems) {
            const productId = Number(item?.productId);
            const variantId = Number(item?.variantId || 0) || null;
            const qty = Number(item?.quantity || 1);
            if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isSafeInteger(qty) || qty <= 0) {
              costMissing = true;
              break;
            }
            const [pRows] = await connection.execute<any[]>(
              `SELECT price, cost_price, price_unit, currency FROM products WHERE id = ? AND merchantId = ? LIMIT 1`,
              [productId, input.merchantId],
            );
            let p = Array.isArray(pRows) ? pRows[0] : undefined;
            if (variantId && p) {
              const [vRows] = await connection.execute<any[]>(
                `SELECT price, cost_price, price_unit FROM product_variants WHERE id = ? AND product_id = ? AND merchant_id = ? AND is_active = 1 LIMIT 1`,
                [variantId, productId, input.merchantId],
              );
              const v = Array.isArray(vRows) ? vRows[0] : undefined;
              p = v ? { ...v, currency: p.currency } : undefined;
            }
            if (!p || p.price_unit !== 'minor' || p.currency !== 'SAR' || p.cost_price == null) {
              costMissing = true;
              break;
            }
            subtotalMinor += requireMinor(p.price) * qty;
            costMinor += requireMinor(p.cost_price) * qty;
          }
        }
        if (costMissing) {
          return { scheduled: false, reason: 'margin_blocked' };
        }
        const discountMinor = effectiveDiscountPercent > 0
          ? Math.round((subtotalMinor * effectiveDiscountPercent) / 100)
          : effectiveDiscountFixedMinor;
        const netTotalMinor = Math.max(0, subtotalMinor - discountMinor);
        const margin = calculateCheckoutMargin(
          netTotalMinor,
          costMinor,
          { taxMinor: 0, shippingCostMinor: 0, otherCostMinor: 0 },
          marginPolicy.policy.minPercent,
        );
        if (!margin.passes) {
          return { scheduled: false, reason: 'margin_blocked' };
        }
      }
    } finally {
      connection.release();
    }
  }

  const campaignName = `gov-cart-${input.merchantId}-${input.cartId}`;
  const [existing] = await pool.execute<any[]>(
    'SELECT id, status FROM campaigns WHERE merchantId = ? AND name = ? LIMIT 1',
    [input.merchantId, campaignName],
  );
  if (Array.isArray(existing) && existing.length > 0) {
    return { scheduled: false, reason: 'already_processed' };
  }

  // Atomic CAS claim on abandoned_carts prevents concurrent duplicate campaign creation/enqueue
  const [claimedCart] = await pool.execute<any>(
    'UPDATE abandoned_carts SET reminderSent = 1, reminderSentAt = NOW(), updatedAt = NOW() WHERE id = ? AND merchantId = ? AND reminderSent = 0 AND recovered = 0',
    [input.cartId, input.merchantId],
  );
  if (Number(claimedCart?.affectedRows || 0) !== 1) {
    return { scheduled: false, reason: 'already_processed' };
  }

  const discountLine = policy.discountCode
    ? `\nاستخدم كود الخصم: ${policy.discountCode}`
    : '';
  const greeting = cart.customerName ? `مرحباً ${String(cart.customerName).trim()}،` : 'مرحباً،';
  const message = `${greeting} لاحظنا أنك تركت منتجات في سلتك ولم تكمل الطلب.${discountLine}\nإذا احتجت أي مساعدة لإتمام الطلب يسعدنا خدمتك.`;

  const [created] = await pool.execute<any>(
    `INSERT INTO campaigns (merchantId, name, message, imageUrl, targetAudience, status)
     VALUES (?, ?, ?, NULL, '{}', 'draft')`,
    [input.merchantId, campaignName, message],
  );
  const campaignId = Number(created.insertId);
  const definition = campaignDefinitionKey({
    name: campaignName,
    message,
    imageUrl: null,
    targetAudience: '{}',
    scheduledAt: null,
    status: 'draft',
  });

  const enqueued = await enqueueCampaignDeliveries({
    campaignId,
    merchantId: input.merchantId,
    expectedDefinition: definition,
    recipients: [{ phone }],
    delayMinutes: policy.delayMinutes,
  });

  return { scheduled: true, campaignId, queued: enqueued.queued };
}

/**
 * Schedules a governed, opt-in post-delivery review invitation strictly through
 * `campaign_delivery_outbox` for orders with `status === 'delivered'`.
 */
export async function scheduleGovernedDeliveredReviewInvite(input: {
  merchantId: number;
  orderId: number;
  policy: GovernedDeliveredReviewPolicy;
}): Promise<GovernedAutomationScheduleResult> {
  z.number().int().positive().parse(input.merchantId);
  z.number().int().positive().parse(input.orderId);
  const policy = deliveredReviewPolicySchema.parse(input.policy);
  if (!policy.enabled) {
    return { scheduled: false, reason: 'policy_disabled' };
  }

  const pool = await getPool();
  if (!pool) return { scheduled: false, reason: 'storage_unavailable' };

  const [orderRows] = await pool.execute<any[]>(
    `SELECT id, merchantId, orderNumber, customerPhone, customerName, status, reviewRequested
       FROM orders
      WHERE id = ? AND merchantId = ?
      LIMIT 1`,
    [input.orderId, input.merchantId],
  );
  const order = Array.isArray(orderRows) ? orderRows[0] : undefined;
  if (!order) return { scheduled: false, reason: 'not_found' };
  if (order.status !== 'delivered') {
    return { scheduled: false, reason: 'order_not_delivered' };
  }
  if (Number(order.reviewRequested) === 1) {
    return { scheduled: false, reason: 'already_processed' };
  }

  const phone = normalizeCampaignPhone(String(order.customerPhone || ''));
  if (!phone) return { scheduled: false, reason: 'invalid_phone' };

  const consented = await hasActiveCampaignConsent(input.merchantId, phone);
  if (!consented) return { scheduled: false, reason: 'consent_missing' };

  const campaignName = `gov-review-${input.merchantId}-${input.orderId}`;
  const [existing] = await pool.execute<any[]>(
    'SELECT id FROM campaigns WHERE merchantId = ? AND name = ? LIMIT 1',
    [input.merchantId, campaignName],
  );
  if (Array.isArray(existing) && existing.length > 0) {
    return { scheduled: false, reason: 'already_processed' };
  }

  // Atomic CAS claim prevents concurrent duplicate review invitations
  const [claimedOrder] = await pool.execute<any>(
    `UPDATE orders SET reviewRequested = 1, reviewRequestedAt = NOW(), updatedAt = NOW()
      WHERE id = ? AND merchantId = ? AND status = 'delivered' AND COALESCE(reviewRequested, 0) = 0`,
    [input.orderId, input.merchantId],
  );
  if (Number(claimedOrder?.affectedRows || 0) !== 1) {
    return { scheduled: false, reason: 'already_processed' };
  }

  const orderRef = order.orderNumber || String(order.id);
  const greeting = order.customerName ? `مرحباً ${String(order.customerName).trim()}،` : 'مرحباً،';
  const message = `${greeting} نتمنى أن يكون طلبك #${orderRef} قد نال إعجابك!\nيسعدنا تقييمك لتجربتك من 1 إلى 5 مع أي ملاحظات تهمك.`;

  const [created] = await pool.execute<any>(
    `INSERT INTO campaigns (merchantId, name, message, imageUrl, targetAudience, status)
     VALUES (?, ?, ?, NULL, '{}', 'draft')`,
    [input.merchantId, campaignName, message],
  );
  const campaignId = Number(created.insertId);
  const definition = campaignDefinitionKey({
    name: campaignName,
    message,
    imageUrl: null,
    targetAudience: '{}',
    scheduledAt: null,
    status: 'draft',
  });

  const enqueued = await enqueueCampaignDeliveries({
    campaignId,
    merchantId: input.merchantId,
    expectedDefinition: definition,
    recipients: [{ phone }],
  });

  return { scheduled: true, campaignId, queued: enqueued.queued };
}
