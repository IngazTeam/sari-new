import type { PoolConnection } from 'mysql2/promise';
import { getPool } from '../db';
import { assertRuntimeSchema } from '../db/schema-readiness';
import { projectTapPurchaseMemory } from '../ai/verified-purchase-memory';
import { assertSalesPaymentFactSchema, recordTapSalesPaymentFact } from '../ai/sales-payment-facts';
import {
  planTapWebhookTransition,
  type StoredTapPaymentStatus,
  type TapTransitionStatus,
} from './tap-transition';

type PaymentRow = {
  id: number;
  merchant_id: number;
  order_id: number | null;
  booking_id: number | null;
  amount: number;
  currency: string;
  status: StoredTapPaymentStatus;
  metadata: string | null;
};

type Target = { kind: 'order' | 'booking'; id: number };

export type AppliedTapOrderPaymentState = {
  kind: 'transitioned' | 'noop' | 'invalid';
  status: StoredTapPaymentStatus;
  target?: Target;
  conversationId?: number;
};

export class TapOrderPaymentIntegrityError extends Error {
  readonly code = 'TAP_ORDER_PAYMENT_INTEGRITY';

  constructor(message = 'Tap order payment target failed integrity checks') {
    super(message);
    this.name = 'TapOrderPaymentIntegrityError';
  }
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function readLocalMetadata(value: string | null): { paymentLinkId?: number; conversationId?: number } {
  try {
    const parsed = value ? JSON.parse(value) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return {
      paymentLinkId: positiveInteger((parsed as Record<string, unknown>).paymentLinkId),
      conversationId: positiveInteger((parsed as Record<string, unknown>).conversationId),
    };
  } catch {
    return {};
  }
}

function storedStatus(status: TapTransitionStatus): StoredTapPaymentStatus {
  if (status === 'completed') return 'captured';
  if (status === 'processing') return 'authorized';
  return status;
}

function affectedRows(result: unknown): number {
  return Number((result as { affectedRows?: unknown })?.affectedRows || 0);
}

function assertPaymentIdentity(
  payment: PaymentRow | undefined,
  input: {
    expectedMerchantId: number;
    expectedAmount: number;
    expectedCurrency: string;
  },
): asserts payment is PaymentRow {
  if (
    !payment
    || payment.merchant_id !== input.expectedMerchantId
    || payment.amount !== input.expectedAmount
    || payment.currency !== input.expectedCurrency
  ) {
    throw new TapOrderPaymentIntegrityError('Local payment disappeared or changed identity');
  }
}

function paymentTarget(payment: PaymentRow): Target {
  const hasOrder = positiveInteger(payment.order_id) !== undefined;
  const hasBooking = positiveInteger(payment.booking_id) !== undefined;
  if (hasOrder === hasBooking) {
    throw new TapOrderPaymentIntegrityError('Payment must own exactly one local target');
  }
  return hasOrder
    ? { kind: 'order', id: Number(payment.order_id) }
    : { kind: 'booking', id: Number(payment.booking_id) };
}

/**
 * Applies the payment state, local target projection, and payment-link counters
 * in one MySQL transaction. Provider calls and customer notifications are kept
 * outside this boundary and use their own idempotency ledger.
 */
export type TapOrderPaymentStateInput = {
  paymentId: number;
  tapChargeId: string;
  providerStatus: string;
  expectedMerchantId: number;
  expectedAmount: number;
  expectedCurrency: string;
};

export async function applyTapOrderPaymentState(input: TapOrderPaymentStateInput): Promise<AppliedTapOrderPaymentState> {
  await assertTapOrderPaymentStateSchema();
  const pool = await getPool();
  if (!pool) throw new Error('Database unavailable');
  const connection = await pool.getConnection();
  let inTransaction = false;
  let connectionReusable = true;

  try {
    // Each customer projection is locked after the target/payment. Fresh committed reads
    // then include other orders that settled while this transaction waited for that lock.
    // Financial identity and competing-payment checks still use explicit row locks below.
    await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    inTransaction = true;

    const result = await applyTapOrderPaymentStateInTransaction(connection, input);
    try {
      await connection.commit();
      inTransaction = false;
    } catch (error) {
      connectionReusable = false;
      throw error;
    }
    return result;
  } catch (error) {
    if (inTransaction && connectionReusable) {
      try {
        await connection.rollback();
        inTransaction = false;
      } catch {
        connectionReusable = false;
      }
    }
    throw error;
  } finally {
    if (connectionReusable) connection.release();
    else connection.destroy();
  }
}


export async function assertTapOrderPaymentStateSchema() {
  await assertSalesPaymentFactSchema();
  await assertRuntimeSchema('Tap order payment state', [
    { table: 'orders', columns: ['payment_status'] },
    { table: 'order_payments', columns: ['last_webhook_status', 'last_webhook_at'] },
    { table: 'ai_purchase_outcomes', uniqueIndexes: ['uq_purchase_outcome'] },
    { table: 'customer_profiles', columns: ['memory_version', 'verified_purchase_count', 'verified_spend_by_currency'] },
  ], { cacheSuccess: false });

}

/** Caller owns begin/commit/rollback; financial effects and verified memory remain atomic. */
export async function applyTapOrderPaymentStateInTransaction(connection: PoolConnection, input: TapOrderPaymentStateInput): Promise<AppliedTapOrderPaymentState> {
  if (
    !Number.isSafeInteger(input.paymentId) || input.paymentId <= 0
    || !Number.isSafeInteger(input.expectedMerchantId) || input.expectedMerchantId <= 0
    || !Number.isSafeInteger(input.expectedAmount) || input.expectedAmount <= 0
    || !/^[A-Z]{3}$/.test(input.expectedCurrency)
    || !/^chg_[A-Za-z0-9_-]{6,255}$/.test(input.tapChargeId)
  ) {
    throw new TapOrderPaymentIntegrityError('Invalid local payment identity');
  }
  // Discover the target without locking the payment first. Every competing
  // payment for the same target then takes the target lock before its own
  // payment lock, avoiding the payment-A -> target -> payment-B deadlock.
  const [paymentRows] = await connection.execute(
    `SELECT id, merchant_id, order_id, booking_id, amount, currency, status, metadata
       FROM order_payments
      WHERE id = ? AND tap_charge_id = ?
      LIMIT 1`,
    [input.paymentId, input.tapChargeId],
  );
  let payment = (paymentRows as PaymentRow[])[0];
  assertPaymentIdentity(payment, input);
  const target = paymentTarget(payment);
  if (target.kind === 'order') {
    const [targetRows] = await connection.execute(
      `SELECT id FROM orders
        WHERE id = ? AND merchantId = ?
        LIMIT 1 FOR UPDATE`,
      [target.id, payment.merchant_id],
    );
    if (!(targetRows as Array<{ id: number }>)[0]) throw new TapOrderPaymentIntegrityError();
  } else {
    const [targetRows] = await connection.execute(
      `SELECT b.id
         FROM bookings b
         JOIN services s ON s.id = b.service_id AND s.merchant_id = b.merchant_id
        WHERE b.id = ? AND b.merchant_id = ?
        LIMIT 1 FOR UPDATE`,
      [target.id, payment.merchant_id],
    );
    if (!(targetRows as Array<{ id: number }>)[0]) throw new TapOrderPaymentIntegrityError();
  }

  const [lockedPaymentRows] = await connection.execute(
    `SELECT id, merchant_id, order_id, booking_id, amount, currency, status, metadata
       FROM order_payments
      WHERE id = ? AND tap_charge_id = ?
      LIMIT 1 FOR UPDATE`,
    [input.paymentId, input.tapChargeId],
  );
  const lockedPayment = (lockedPaymentRows as PaymentRow[])[0];
  assertPaymentIdentity(lockedPayment, input);
  const lockedTarget = paymentTarget(lockedPayment);
  if (lockedTarget.kind !== target.kind || lockedTarget.id !== target.id) {
    throw new TapOrderPaymentIntegrityError('Local payment target changed while acquiring locks');
  }
  payment = lockedPayment;

  const metadata = readLocalMetadata(payment.metadata);
  if (metadata.paymentLinkId) {
    const [linkRows] = await connection.execute(
      `SELECT id, merchant_id, order_id, booking_id, amount, currency
         FROM payment_links
        WHERE id = ?
        LIMIT 1 FOR UPDATE`,
      [metadata.paymentLinkId],
    );
    const link = (linkRows as Array<Record<string, unknown>>)[0];
    if (
      !link
      || Number(link.merchant_id) !== payment.merchant_id
      || Number(link.amount) !== payment.amount
      || String(link.currency) !== payment.currency
      || (target.kind === 'order'
        ? Number(link.order_id) !== target.id || link.booking_id != null
        : Number(link.booking_id) !== target.id || link.order_id != null)
    ) {
      throw new TapOrderPaymentIntegrityError('Payment link no longer matches its local target');
    }
  }

  const transition = planTapWebhookTransition(payment.status, input.providerStatus);
  if (transition.kind !== 'transition') {
    if (transition.kind === 'noop' && (payment.status === 'captured' || payment.status === 'refunded')) {
      await projectTapPurchaseMemory(connection, { merchantId: payment.merchant_id, paymentId: payment.id, conversationId: metadata.conversationId });
    }
    return {
      kind: transition.kind,
      status: payment.status,
      target,
      conversationId: metadata.conversationId,
    };
  }

  const nextStatus = storedStatus(transition.status);
  if (nextStatus === 'captured' || nextStatus === 'refunded') {
    const [settledRows] = target.kind === 'order'
      ? await connection.execute(
        `SELECT id FROM order_payments FORCE INDEX (order_payments_order_id_idx)
          WHERE merchant_id = ? AND order_id = ? AND id <> ?
            AND status IN ('captured', 'refunded')
          LIMIT 1 FOR UPDATE`,
        [payment.merchant_id, target.id, payment.id],
      )
      : await connection.execute(
        `SELECT id FROM order_payments FORCE INDEX (order_payments_booking_id_idx)
          WHERE merchant_id = ? AND booking_id = ? AND id <> ?
            AND status IN ('captured', 'refunded')
          LIMIT 1 FOR UPDATE`,
        [payment.merchant_id, target.id, payment.id],
      );
    if ((settledRows as Array<{ id: number }>)[0]) {
      throw new TapOrderPaymentIntegrityError('Target already has another settled payment');
    }
  }
  const timestampColumn = nextStatus === 'authorized'
    ? 'authorized_at'
    : nextStatus === 'captured'
      ? 'captured_at'
      : nextStatus === 'failed'
        ? 'failed_at'
        : nextStatus === 'refunded'
          ? 'refunded_at'
          : null;
  const timestampAssignment = timestampColumn ? `, ${timestampColumn} = COALESCE(${timestampColumn}, NOW())` : '';
  const [paymentUpdate] = await connection.execute(
    `UPDATE order_payments
        SET status = ?, last_webhook_status = ?, last_webhook_at = NOW(), updated_at = NOW()
            ${timestampAssignment}
      WHERE id = ? AND status = ?`,
    [nextStatus, input.providerStatus.slice(0, 32), payment.id, payment.status],
  );
  if (affectedRows(paymentUpdate) !== 1) throw new Error('Concurrent Tap payment transition conflict');

  if (target.kind === 'order' && (nextStatus === 'captured' || nextStatus === 'refunded')) {
    await connection.execute(
      `UPDATE orders
          SET payment_status = ?,
              status = CASE
                WHEN ? = 'captured' AND status = 'pending' THEN 'paid'
                WHEN ? = 'refunded' AND status IN ('pending', 'paid', 'processing') THEN 'cancelled'
                ELSE status
              END,
              updatedAt = NOW()
        WHERE id = ? AND merchantId = ?`,
      [
        nextStatus === 'captured' ? 'paid' : nextStatus === 'refunded' ? 'refunded' : 'unpaid',
        nextStatus,
        nextStatus,
        target.id,
        payment.merchant_id,
      ],
    );
  } else if (target.kind === 'booking' && (nextStatus === 'captured' || nextStatus === 'refunded')) {
    await connection.execute(
      `UPDATE bookings
          SET payment_status = ?,
              confirmed_at = CASE WHEN ? = 'captured' THEN COALESCE(confirmed_at, NOW()) ELSE confirmed_at END,
              cancelled_at = CASE WHEN ? = 'refunded' AND status IN ('pending', 'confirmed') THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
              status = CASE
                WHEN ? = 'captured' AND status = 'pending' THEN 'confirmed'
                WHEN ? = 'refunded' AND status IN ('pending', 'confirmed') THEN 'cancelled'
                ELSE status
              END,
              updated_at = NOW()
        WHERE id = ? AND merchant_id = ?`,
      [
        nextStatus === 'captured' ? 'paid' : nextStatus === 'refunded' ? 'refunded' : 'unpaid',
        nextStatus,
        nextStatus,
        nextStatus,
        nextStatus,
        target.id,
        payment.merchant_id,
      ],
    );
  }

  if (metadata.paymentLinkId) {
    if (nextStatus === 'captured') {
      await connection.execute(
        `UPDATE payment_links
            SET usage_count = usage_count + 1,
                successful_payments = successful_payments + 1,
                total_collected = total_collected + ?,
                status = CASE WHEN max_usage_count IS NOT NULL AND usage_count + 1 >= max_usage_count THEN 'completed' ELSE status END,
                is_active = CASE WHEN max_usage_count IS NOT NULL AND usage_count + 1 >= max_usage_count THEN 0 ELSE is_active END,
                updated_at = NOW()
          WHERE id = ? AND merchant_id = ?`,
        [payment.amount, metadata.paymentLinkId, payment.merchant_id],
      );
    } else if (nextStatus === 'failed' || nextStatus === 'cancelled') {
      await connection.execute(
        `UPDATE payment_links
            SET failed_payments = failed_payments + 1, updated_at = NOW()
          WHERE id = ? AND merchant_id = ?`,
        [metadata.paymentLinkId, payment.merchant_id],
      );
    } else if (nextStatus === 'refunded') {
      await connection.execute(
        `UPDATE payment_links
            SET successful_payments = GREATEST(successful_payments - 1, 0),
                total_collected = GREATEST(total_collected - ?, 0),
                updated_at = NOW()
          WHERE id = ? AND merchant_id = ?`,
        [payment.amount, metadata.paymentLinkId, payment.merchant_id],
      );
    }
  }

  if (nextStatus === 'captured' || nextStatus === 'refunded') {
    if (target.kind === 'order') {
      await applyPostPaymentFulfillmentEffects(connection, {
        merchantId: payment.merchant_id,
        orderId: target.id,
        paymentId: payment.id,
        nextStatus,
      });
    }
    await projectTapPurchaseMemory(connection, { merchantId: payment.merchant_id, paymentId: payment.id, conversationId: metadata.conversationId });
    await recordTapSalesPaymentFact(connection, payment.merchant_id, payment.id);
  }
  return {
    kind: 'transitioned',
    status: nextStatus,
    target,
    conversationId: metadata.conversationId,
  };
}

type OrderItemLine = { productId: number; variantId: number | null; quantity: number };

function parseOrderItemsForFulfillment(rawItems: unknown): OrderItemLine[] {
  if (!rawItems) return [];
  try {
    const parsed = typeof rawItems === 'string' ? JSON.parse(rawItems) : rawItems;
    if (!Array.isArray(parsed)) return [];
    const lines: OrderItemLine[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const productId = Number((entry as any).productId);
      const quantity = Number((entry as any).quantity);
      const rawVariant = (entry as any).variantId;
      const variantId = rawVariant == null ? null : Number(rawVariant);
      if (
        Number.isSafeInteger(productId) && productId > 0
        && Number.isSafeInteger(quantity) && quantity > 0
        && (variantId === null || (Number.isSafeInteger(variantId) && variantId > 0))
      ) {
        lines.push({ productId, variantId, quantity });
      }
    }
    return lines.sort((a, b) => a.productId - b.productId || (a.variantId ?? 0) - (b.variantId ?? 0));
  } catch {
    return [];
  }
}

/**
 * Atomically deducts/restores product stock and manages deferred shipping outbox
 * events inside the Tap payment state transaction. Never rolls back a captured
 * Tap payment due to insufficient stock; instead flags oversold_review_required.
 */
export async function applyPostPaymentFulfillmentEffects(
  connection: PoolConnection,
  input: {
    merchantId: number;
    orderId: number;
    paymentId: number;
    nextStatus: 'captured' | 'refunded';
  },
): Promise<{ oversold: boolean; stockDeducted: boolean; stockRestored: boolean }> {
  const [orderRows] = await connection.execute(
    `SELECT id, items, stock_deducted, stock_restored, oversold_review_required,
            fulfillment_state, shipping_city, shipping_address, city, address
       FROM orders
      WHERE id = ? AND merchantId = ?
      LIMIT 1 FOR UPDATE`,
    [input.orderId, input.merchantId],
  );
  const order = Array.isArray(orderRows) ? (orderRows as Array<Record<string, unknown>>)[0] : undefined;
  if (!order) {
    return { oversold: false, stockDeducted: false, stockRestored: false };
  }
  const items = parseOrderItemsForFulfillment(order.items);

  if (input.nextStatus === 'captured') {
    let oversold = false;
    let stockDeducted = Number(order.stock_deducted ?? 0) === 1;
    const deductedItems: Array<{ productId: number; variantId?: number; quantity: number }> = [];
    if (!stockDeducted) {
      for (const item of items) {
        const [pRows] = await connection.execute(
          `SELECT id, stock, track_inventory, has_variants
             FROM products
            WHERE id = ? AND merchantId = ?
            LIMIT 1 FOR UPDATE`,
          [item.productId, input.merchantId],
        );
        const product = Array.isArray(pRows) ? (pRows as Array<Record<string, unknown>>)[0] : undefined;
        if (!product || Number(product.track_inventory) !== 1) continue;
        if (item.variantId) {
          const [vRows] = await connection.execute(
            `SELECT id, stock
               FROM product_variants
              WHERE id = ? AND product_id = ? AND merchant_id = ?
              LIMIT 1 FOR UPDATE`,
            [item.variantId, item.productId, input.merchantId],
          );
          const variant = Array.isArray(vRows) ? (vRows as Array<Record<string, unknown>>)[0] : undefined;
          const availableStock = Math.max(0, Number(variant?.stock ?? 0));
          if (!variant || availableStock < item.quantity) {
            oversold = true;
          }
          if (variant) {
            const actualDeducted = Math.min(availableStock, item.quantity);
            if (actualDeducted > 0) {
              deductedItems.push({ productId: item.productId, variantId: item.variantId, quantity: actualDeducted });
              await connection.execute(
                `UPDATE product_variants
                    SET stock = GREATEST(COALESCE(stock, 0) - ?, 0)
                  WHERE id = ? AND product_id = ? AND merchant_id = ?`,
                [actualDeducted, item.variantId, item.productId, input.merchantId],
              );
            }
          }
        } else {
          const availableStock = Math.max(0, Number(product.stock ?? 0));
          if (availableStock < item.quantity) {
            oversold = true;
          }
          const actualDeducted = Math.min(availableStock, item.quantity);
          if (actualDeducted > 0) {
            deductedItems.push({ productId: item.productId, quantity: actualDeducted });
            await connection.execute(
              `UPDATE products
                  SET stock = GREATEST(COALESCE(stock, 0) - ?, 0)
                WHERE id = ? AND merchantId = ?`,
              [actualDeducted, item.productId, input.merchantId],
            );
          }
        }
      }
      await connection.execute(
        `UPDATE orders
            SET stock_deducted = 1,
                oversold_review_required = CASE WHEN ? = 1 THEN 1 ELSE oversold_review_required END,
                fulfillment_state = CASE WHEN ? = 1 THEN 'oversold_review' ELSE 'ready_for_shipment' END
          WHERE id = ? AND merchantId = ?`,
        [oversold ? 1 : 0, oversold ? 1 : 0, input.orderId, input.merchantId],
      );
      stockDeducted = true;
    }

    const payload = JSON.stringify({
      orderId: input.orderId,
      paymentId: input.paymentId,
      oversold,
      deductedItems,
      shippingCity: order.shipping_city ?? order.city ?? null,
      shippingAddress: order.shipping_address ?? order.address ?? null,
    });
    await connection.execute(
      `INSERT INTO order_fulfillment_events (merchant_id, order_id, event_type, status, payload_json)
       VALUES (?, ?, 'order.paid_ready_for_shipment', 'pending', ?)
       ON DUPLICATE KEY UPDATE status = status`,
      [input.merchantId, input.orderId, payload],
    );
    if (oversold) {
      await connection.execute(
        `INSERT INTO order_fulfillment_events (merchant_id, order_id, event_type, status, payload_json)
         VALUES (?, ?, 'order.oversold_review_required', 'pending', ?)
         ON DUPLICATE KEY UPDATE status = status`,
        [input.merchantId, input.orderId, payload],
      );
    }
    return { oversold, stockDeducted, stockRestored: false };
  }

  // REFUNDED path: idempotent stock restoration & outbox cancellation
  let stockRestored = Number(order.stock_restored ?? 0) === 1;
  const wasDeducted = Number(order.stock_deducted ?? 0) === 1;
  if (wasDeducted && !stockRestored) {
    // Prefer exact deducted quantities persisted in order_fulfillment_events to prevent phantom stock on oversold refunds
    let itemsToRestore = items;
    try {
      const [evRows] = await connection.execute(
        `SELECT payload_json FROM order_fulfillment_events
          WHERE order_id = ? AND merchant_id = ? AND event_type = 'order.paid_ready_for_shipment'
          LIMIT 1`,
        [input.orderId, input.merchantId],
      );
      const rawPayload = Array.isArray(evRows) ? (evRows as Array<Record<string, unknown>>)[0]?.payload_json : undefined;
      const parsedPayload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
      if (parsedPayload && Array.isArray((parsedPayload as any).deductedItems)) {
        itemsToRestore = parseOrderItemsForFulfillment((parsedPayload as any).deductedItems);
      }
    } catch {
      // Fallback to order items if event payload unavailable
    }
    for (const item of itemsToRestore) {
      const [pRows] = await connection.execute(
        `SELECT id, track_inventory
           FROM products
          WHERE id = ? AND merchantId = ?
          LIMIT 1 FOR UPDATE`,
        [item.productId, input.merchantId],
      );
      const product = Array.isArray(pRows) ? (pRows as Array<Record<string, unknown>>)[0] : undefined;
      if (!product || Number(product.track_inventory) !== 1) continue;
      if (item.variantId) {
        await connection.execute(
          `UPDATE product_variants
              SET stock = COALESCE(stock, 0) + ?
            WHERE id = ? AND product_id = ? AND merchant_id = ?`,
          [item.quantity, item.variantId, item.productId, input.merchantId],
        );
      } else {
        await connection.execute(
          `UPDATE products
              SET stock = COALESCE(stock, 0) + ?
            WHERE id = ? AND merchantId = ?`,
          [item.quantity, item.productId, input.merchantId],
        );
      }
    }
    await connection.execute(
      `UPDATE orders
          SET stock_restored = 1,
              fulfillment_state = 'cancelled'
        WHERE id = ? AND merchantId = ?`,
      [input.orderId, input.merchantId],
    );
    stockRestored = true;
  }

  await connection.execute(
    `UPDATE order_fulfillment_events
        SET status = 'cancelled', processed_at = NOW()
      WHERE order_id = ? AND merchant_id = ? AND status = 'pending'`,
    [input.orderId, input.merchantId],
  );
  return { oversold: false, stockDeducted: wasDeducted, stockRestored };
}
