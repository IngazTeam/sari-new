import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPool: vi.fn(),
  getOrderById: vi.fn(),
  getPrimaryWhatsAppInstance: vi.fn(),
  sendMerchantWhatsApp: vi.fn(),
  getLoyaltySettings: vi.fn(),
  addPointsToCustomer: vi.fn(),
  hasActiveCampaignConsent: vi.fn(),
  enqueueCampaignDeliveries: vi.fn(),
  readLockedMarginPolicy: vi.fn(),
  getExpiringSubscriptions: vi.fn(),
  getSubscriptionPlanById: vi.fn(),
  getMerchantById: vi.fn(),
  createPaymentTransaction: vi.fn(),
}));

vi.mock('../db', () => ({
  getPool: mocks.getPool,
  getOrderById: mocks.getOrderById,
  getPrimaryWhatsAppInstance: mocks.getPrimaryWhatsAppInstance,
  getExpiringSubscriptions: mocks.getExpiringSubscriptions,
  getSubscriptionPlanById: mocks.getSubscriptionPlanById,
  getMerchantById: mocks.getMerchantById,
  createPaymentTransaction: mocks.createPaymentTransaction,
  getExpiredSubscriptions: vi.fn(async () => []),
  getMerchantSubscriptionById: vi.fn(),
  getWhatsappConnectionByMerchantId: vi.fn(async () => null),
  updateMerchantSubscription: vi.fn(),
  updateMerchantSubscriptionStatus: vi.fn(),
  getMerchantPaymentSettings: vi.fn(async () => null),
}));
vi.mock('../db/connection', () => ({ getPool: mocks.getPool }));
vi.mock('../db_loyalty', () => ({
  getLoyaltySettings: mocks.getLoyaltySettings,
  addPointsToCustomer: mocks.addPointsToCustomer,
}));
vi.mock('../channels/whatsapp/service', () => ({
  sendMerchantWhatsApp: mocks.sendMerchantWhatsApp,
}));
vi.mock('../automation/campaign-guard', () => ({
  hasActiveCampaignConsent: mocks.hasActiveCampaignConsent,
  normalizeCampaignPhone: (phone: string) => {
    const digits = String(phone || '').replace(/\D/g, '').replace(/^00/, '');
    if (/^05\d{8}$/.test(digits)) return `966${digits.slice(1)}`;
    if (/^5\d{8}$/.test(digits)) return `966${digits}`;
    return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
  },
}));
vi.mock('../automation/campaign-delivery-outbox', () => ({
  enqueueCampaignDeliveries: mocks.enqueueCampaignDeliveries,
}));
vi.mock('../ai/checkout-margin-policy', () => ({
  readLockedMarginPolicy: mocks.readLockedMarginPolicy,
}));

import { computeAutoCheckoutTotals, extractShippingDetails } from '../ai/checkout-agreements';
import { normalizeGccPhone, normalizeSaudiPhone } from './payment-link-policy';
import { applyPostPaymentFulfillmentEffects } from './order-payment-state';
import {
  scheduleGovernedAbandonedCartNudge,
  scheduleGovernedDeliveredReviewInvite,
} from '../automation/governed-commerce-automation';
import { handleOrderCompleted } from '../loyalty-integration';
import { autoRenewSubscriptions } from '../_core/subscriptionManager';

describe('Phase 4A: Auto-checkout, GCC phones, fulfillment outbox, loyalty & governed automation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes exact minor-unit auto-checkout totals for tax modes and shipping rules', () => {
    expect(
      computeAutoCheckoutTotals({
        subtotalMinor: 10000,
        discountMinor: 1000,
        taxMode: 'excluded',
        taxBps: 1500,
        shippingMode: 'flat',
        shippingFlatMinor: 2000,
        freeShippingThresholdMinor: 0,
      }),
    ).toEqual({
      subtotal: 10000,
      discount: 1000,
      shipping: 2000,
      tax: 1650,
      total: 12650,
    });

    expect(
      computeAutoCheckoutTotals({
        subtotalMinor: 23000,
        discountMinor: 0,
        taxMode: 'included',
        taxBps: 1500,
        shippingMode: 'free_above',
        shippingFlatMinor: 2500,
        freeShippingThresholdMinor: 20000,
      }),
    ).toEqual({
      subtotal: 23000,
      discount: 0,
      shipping: 0,
      tax: 3000,
      total: 23000,
    });

    expect(() =>
      computeAutoCheckoutTotals({
        subtotalMinor: 1000,
        discountMinor: 0,
        taxMode: 'excluded',
        taxBps: 6000,
        shippingMode: 'none',
        shippingFlatMinor: 0,
        freeShippingThresholdMinor: 0,
      }),
    ).toThrow('Invalid tax_bps');
  });

  it('normalizes Saudi and all GCC mobile numbers while rejecting invalid inputs', () => {
    expect(normalizeSaudiPhone('0501234567')).toBe('501234567');
    expect(normalizeSaudiPhone('+966 50 123 4567')).toBe('501234567');
    expect(normalizeGccPhone('+971 50 123 4567')).toEqual({
      countryCode: '971',
      nationalNumber: '501234567',
      e164: '+971501234567',
    });
    expect(normalizeGccPhone('+965 51234567')).toEqual({
      countryCode: '965',
      nationalNumber: '51234567',
      e164: '+96551234567',
    });
    expect(normalizeGccPhone('+974 33123456')).toEqual({
      countryCode: '974',
      nationalNumber: '33123456',
      e164: '+97433123456',
    });
    expect(normalizeGccPhone('+973 36123456')).toEqual({
      countryCode: '973',
      nationalNumber: '36123456',
      e164: '+97336123456',
    });
    expect(normalizeGccPhone('+968 91234567')).toEqual({
      countryCode: '968',
      nationalNumber: '91234567',
      e164: '+96891234567',
    });
    expect(() => normalizeGccPhone('123')).toThrow();
  });

  it('extracts Arabic/English shipping city and address safely', () => {
    expect(
      extractShippingDetails([
        'نعم أريد الطلب',
        'المدينة: الرياض\nالعنوان: حي الملقا شارع أنس بن مالك',
      ]),
    ).toEqual({
      city: 'الرياض',
      address: 'حي الملقا شارع أنس بن مالك',
    });
  });

  it('deducts stock, flags oversold orders without rolling back, queues outbox, and restores on refund idempotently', async () => {
    const orderState = {
      id: 91,
      items: JSON.stringify([{ productId: 10, variantId: null, quantity: 3 }]),
      stock_deducted: 0,
      stock_restored: 0,
      oversold_review_required: 0,
      fulfillment_state: 'pending',
      shipping_city: 'الرياض',
      shipping_address: 'حي العليا',
    };
    const productState = { id: 10, stock: 2, track_inventory: 1, has_variants: 0 };
    const outboxEvents: Array<{ eventType: string; status: string }> = [];

    const connection: any = {
      execute: vi.fn(async (sql: string, args: any[] = []) => {
        if (sql.includes('FROM orders')) return [[{ ...orderState }]];
        if (sql.includes('FROM products')) return [[{ ...productState }]];
        if (sql.includes('UPDATE products') && sql.includes('GREATEST')) {
          productState.stock = Math.max(0, productState.stock - Number(args[0]));
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE products') && sql.includes('+ ?')) {
          productState.stock += Number(args[0]);
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE orders') && sql.includes('stock_deducted = 1')) {
          orderState.stock_deducted = 1;
          orderState.oversold_review_required = Number(args[0]);
          orderState.fulfillment_state = Number(args[1]) === 1 ? 'oversold_review' : 'ready_for_shipment';
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE orders') && sql.includes('stock_restored = 1')) {
          orderState.stock_restored = 1;
          orderState.fulfillment_state = 'cancelled';
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('INSERT INTO order_fulfillment_events')) {
          const eventType = sql.includes('order.oversold_review_required')
            ? 'order.oversold_review_required'
            : 'order.paid_ready_for_shipment';
          if (!outboxEvents.some(e => e.eventType === eventType)) {
            outboxEvents.push({ eventType, status: 'pending' });
          }
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE order_fulfillment_events')) {
          for (const e of outboxEvents) {
            if (e.status === 'pending') e.status = 'cancelled';
          }
          return [{ affectedRows: outboxEvents.length }];
        }
        return [{ affectedRows: 1 }];
      }),
    };

    const captured = await applyPostPaymentFulfillmentEffects(connection, {
      merchantId: 7,
      orderId: 91,
      paymentId: 41,
      nextStatus: 'captured',
    });
    expect(captured).toEqual({ oversold: true, stockDeducted: true, stockRestored: false });
    expect(productState.stock).toBe(0);
    expect(orderState.oversold_review_required).toBe(1);
    expect(orderState.fulfillment_state).toBe('oversold_review');
    expect(outboxEvents).toEqual([
      { eventType: 'order.paid_ready_for_shipment', status: 'pending' },
      { eventType: 'order.oversold_review_required', status: 'pending' },
    ]);

    // Replay capture does not double-deduct
    const replay = await applyPostPaymentFulfillmentEffects(connection, {
      merchantId: 7,
      orderId: 91,
      paymentId: 41,
      nextStatus: 'captured',
    });
    expect(replay.stockDeducted).toBe(true);
    expect(productState.stock).toBe(0);

    // Refund restores stock once and cancels pending outbox rows
    const refunded = await applyPostPaymentFulfillmentEffects(connection, {
      merchantId: 7,
      orderId: 91,
      paymentId: 41,
      nextStatus: 'refunded',
    });
    expect(refunded).toEqual({ oversold: false, stockDeducted: true, stockRestored: true });
    expect(productState.stock).toBe(3);
    expect(orderState.stock_restored).toBe(1);
    expect(outboxEvents.every(e => e.status === 'cancelled')).toBe(true);

    // Replay refund does not restore stock twice
    await applyPostPaymentFulfillmentEffects(connection, {
      merchantId: 7,
      orderId: 91,
      paymentId: 41,
      nextStatus: 'refunded',
    });
    expect(productState.stock).toBe(3);
  });

  it('enforces opt-in, consent, margin floor, delivered status, and outbox routing for governed automation', async () => {
    const conn = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM products')) {
          return [[{ price: 10000, cost_price: 9000, price_unit: 'minor', currency: 'SAR' }]];
        }
        return [[]];
      }),
      release: vi.fn(),
    };
    const pool = {
      getConnection: vi.fn(async () => conn),
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM abandoned_carts')) {
          return [[{
            id: 5,
            merchantId: 1,
            customerPhone: '966501234567',
            customerName: 'سارة',
            items: JSON.stringify([{ productId: 9, quantity: 1 }]),
            totalAmount: 10000,
            reminderSent: 0,
            recovered: 0,
          }]];
        }
        if (sql.includes('FROM orders')) {
          return [[{
            id: 12,
            merchantId: 1,
            orderNumber: 'ORD-12',
            customerPhone: '966501234567',
            customerName: 'سارة',
            status: 'paid',
            reviewRequested: 0,
          }]];
        }
        if (sql.includes('FROM campaigns')) return [[]];
        if (sql.includes('INSERT INTO campaigns')) return [{ insertId: 77 }];
        return [{ affectedRows: 1 }];
      }),
    };
    mocks.getPool.mockResolvedValue(pool);
    mocks.hasActiveCampaignConsent.mockResolvedValue(true);
    mocks.readLockedMarginPolicy.mockResolvedValue({
      policy: { enabled: true, minPercent: 20 },
      revision: 1,
      evidence: 'a'.repeat(64),
    });
    mocks.enqueueCampaignDeliveries.mockResolvedValue({ queued: 1 });

    expect(
      await scheduleGovernedAbandonedCartNudge({
        merchantId: 1,
        cartId: 5,
        policy: { enabled: false },
      }),
    ).toEqual({ scheduled: false, reason: 'policy_disabled' });

    // Margin floor blocks 15% discount when cost is 9000 on 10000 price (margin < 20%)
    expect(
      await scheduleGovernedAbandonedCartNudge({
        merchantId: 1,
        cartId: 5,
        policy: { enabled: true, discountCode: 'SAVE15', discountPercent: 15 },
      }),
    ).toEqual({ scheduled: false, reason: 'margin_blocked' });

    // Without margin violation, missing consent blocks
    mocks.readLockedMarginPolicy.mockResolvedValue({
      policy: { enabled: false, minPercent: 0 },
      revision: 1,
      evidence: 'a'.repeat(64),
    });
    mocks.hasActiveCampaignConsent.mockResolvedValueOnce(false);
    expect(
      await scheduleGovernedAbandonedCartNudge({
        merchantId: 1,
        cartId: 5,
        policy: { enabled: true },
      }),
    ).toEqual({ scheduled: false, reason: 'consent_missing' });

    // Enqueues through campaign_delivery_outbox when consented
    mocks.hasActiveCampaignConsent.mockResolvedValue(true);
    expect(
      await scheduleGovernedAbandonedCartNudge({
        merchantId: 1,
        cartId: 5,
        policy: { enabled: true },
      }),
    ).toEqual({ scheduled: true, campaignId: 77, queued: 1 });
    expect(mocks.enqueueCampaignDeliveries).toHaveBeenCalledTimes(1);

    // Review invite blocks non-delivered order
    expect(
      await scheduleGovernedDeliveredReviewInvite({
        merchantId: 1,
        orderId: 12,
        policy: { enabled: true },
      }),
    ).toEqual({ scheduled: false, reason: 'order_not_delivered' });

    // Delivered order schedules cleanly via campaign_delivery_outbox
    pool.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM orders')) {
        return [[{
          id: 12,
          merchantId: 1,
          orderNumber: 'ORD-12',
          customerPhone: '966501234567',
          customerName: 'سارة',
          status: 'delivered',
          reviewRequested: 0,
        }]];
      }
      if (sql.includes('FROM campaigns')) return [[]];
      if (sql.includes('INSERT INTO campaigns')) return [{ insertId: 88 }];
      return [{ affectedRows: 1 }];
    });
    expect(
      await scheduleGovernedDeliveredReviewInvite({
        merchantId: 1,
        orderId: 12,
        policy: { enabled: true },
      }),
    ).toEqual({ scheduled: true, campaignId: 88, queued: 1 });
  });

  it('triggers loyalty points & governed WhatsApp notification on delivered orders', async () => {
    mocks.getOrderById.mockResolvedValue({
      id: 33,
      merchantId: 7,
      customerPhone: '966501234567',
      customerName: 'أحمد',
      status: 'delivered',
      totalAmount: 150,
    });
    mocks.getLoyaltySettings.mockResolvedValue({ isEnabled: 1, pointsPerCurrency: 2 });
    mocks.addPointsToCustomer.mockResolvedValue({
      newBalance: 300,
      newTier: null,
      tierUpgraded: false,
      alreadyApplied: false,
    });
    mocks.getPrimaryWhatsAppInstance.mockResolvedValue({ id: 5, status: 'active' });
    mocks.getPool.mockResolvedValue({ execute: vi.fn(async () => [[]]) });
    mocks.sendMerchantWhatsApp.mockResolvedValue({ accepted: true, status: 'sent' });

    await handleOrderCompleted(33);

    expect(mocks.addPointsToCustomer).toHaveBeenCalledWith(
      7,
      '966501234567',
      300,
      'Order #33',
      'طلب رقم #33',
      33,
    );
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledWith(
      expect.objectContaining({
        merchantId: 7,
        idempotencyKey: 'loyalty:points:7:33',
        to: '966501234567',
      }),
    );
  });

  it('sends idempotent governed subscription renewal reminders without charging cards', async () => {
    const inTwoDays = new Date(Date.now() + 2 * 86_400_000).toISOString();
    mocks.getExpiringSubscriptions.mockResolvedValue([
      {
        id: 101,
        merchantId: 7,
        planId: 2,
        status: 'active',
        autoRenew: true,
        billingCycle: 'monthly',
        endDate: inTwoDays,
      },
    ]);
    mocks.getSubscriptionPlanById.mockResolvedValue({
      id: 2,
      name: 'Pro',
      nameAr: 'برو',
      monthlyPrice: '199.00',
      yearlyPrice: '1990.00',
      currency: 'SAR',
    });
    mocks.getMerchantById.mockResolvedValue({
      id: 7,
      phone: '966501234567',
    });
    mocks.getPrimaryWhatsAppInstance.mockResolvedValue({ id: 5, status: 'active' });
    const sentKeys = new Set<string>();
    mocks.getPool.mockResolvedValue({
      execute: vi.fn(async (sql: string, args: any[]) => {
        if (sql.includes('FROM whatsapp_message_deliveries')) {
          return [sentKeys.has(args[1]) ? [{ id: 1 }] : []];
        }
        if (sql.includes('FROM payment_transactions')) {
          return [[]];
        }
        return [{ affectedRows: 1 }];
      }),
    });
    mocks.sendMerchantWhatsApp.mockImplementation(async (input: any) => {
      sentKeys.add(input.idempotencyKey);
      return { accepted: true, status: 'sent' };
    });

    const first = await autoRenewSubscriptions();
    expect(first).toEqual({ success: 1, failed: 0 });
    expect(mocks.createPaymentTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledWith(
      expect.objectContaining({
        merchantId: 7,
        text: expect.stringContaining('/merchant/subscription/plans'),
      }),
    );

    // Second run on same day/stage does not spam merchant
    const second = await autoRenewSubscriptions();
    expect(second).toEqual({ success: 0, failed: 0 });
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledTimes(1);
  });
});
