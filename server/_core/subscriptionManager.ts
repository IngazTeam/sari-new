/**
 * Subscription Manager
 * 
 * This module provides utilities for managing merchant subscriptions,
 * including proration calculations, expiry checks, and auto-renewal.
 */

import {
  createPaymentTransaction,
  getExpiredSubscriptions,
  getExpiringSubscriptions,
  getMerchantById,
  getMerchantSubscriptionById,
  getPool,
  getPrimaryWhatsAppInstance,
  getSubscriptionPlanById,
  getWhatsappConnectionByMerchantId,
  updateMerchantSubscription,
  updateMerchantSubscriptionStatus,
} from '../db';
import { buildPublicUrl } from '../utils/public-url';

import { subscriptionTimestamp } from '../../shared/subscription-usage';
import { billingCurrency, billingPriceMinor } from '../subscriptions/billing-price';

// ============================================
// Types
// ============================================

export interface ProrationResult {
	proratedAmount: number;
	daysUsed: number;
	daysRemaining: number;
	oldPlanDailyRate: number;
	newPlanDailyRate: number;
	creditAmount: number;
	chargeAmount: number;
}

// ============================================
// Calculate Proration
// ============================================

/**
 * Calculate proration when upgrading or downgrading a subscription
 * 
 * @param subscriptionId - Current subscription ID
 * @param newPlanId - New plan ID
 * @param newBillingCycle - New billing cycle (monthly or yearly)
 * @returns Proration calculation result
 */
export async function calculateProration(
	subscriptionId: number,
	newPlanId: number,
	newBillingCycle: 'monthly' | 'yearly'
): Promise<ProrationResult> {
	// Get current subscription
	const subscription = await getMerchantSubscriptionById(subscriptionId);
	if (!subscription) {
		throw new Error('Subscription not found');
	}

	// Get current plan
	const currentPlan = await getSubscriptionPlanById(subscription.planId!);
	if (!currentPlan) {
		throw new Error('Current plan not found');
	}

	// Get new plan
	const newPlan = await getSubscriptionPlanById(newPlanId);
	if (!newPlan) {
		throw new Error('New plan not found');
	}

	return calculateProrationValues(subscription, currentPlan, newPlan, newBillingCycle);
}

/** Pure arithmetic shared by the read-only checkout review and legacy adapter. */
export function calculateProrationValues(
 subscription: { startDate: Date | string; endDate: Date | string; status: string; billingCycle: string },
 currentPlan: { monthlyPrice: string; yearlyPrice: string; currency: string },
 newPlan: { monthlyPrice: string; yearlyPrice: string; currency: string },
 newBillingCycle: 'monthly' | 'yearly',
 now = Date.now(),
): ProrationResult {
	// Reject invalid periods before computing credit. A trial has no paid credit.
	const start = subscription.startDate instanceof Date ? subscription.startDate.getTime() : subscriptionTimestamp(subscription.startDate) ?? NaN;
	const end = subscription.endDate instanceof Date ? subscription.endDate.getTime() : subscriptionTimestamp(subscription.endDate) ?? NaN;
	if (![now, start, end].every(Number.isFinite) || end <= start || now < start || now >= end ||
		!['active', 'trial'].includes(subscription.status) ||
		!['monthly', 'yearly'].includes(subscription.billingCycle) ||
		!['monthly', 'yearly'].includes(newBillingCycle)) throw new Error('INVALID_PRORATION_PERIOD');
	if (billingCurrency(currentPlan.currency) !== billingCurrency(newPlan.currency))
		throw new Error('PRORATION_CURRENCY_MISMATCH');
	const oldMinor = billingPriceMinor(subscription.billingCycle === 'monthly'
		? currentPlan.monthlyPrice : currentPlan.yearlyPrice, true);
	const newMinor = billingPriceMinor(newBillingCycle === 'monthly'
		? newPlan.monthlyPrice : newPlan.yearlyPrice);
	const day = 86_400_000;
	const totalDays = Math.ceil((end - start) / day);
	const daysUsed = Math.min(totalDays, Math.max(0, Math.ceil((now - start) / day)));
	const daysRemaining = totalDays - daysUsed;
	const oldPlanDailyRate = oldMinor / 100 / totalDays;
	const newPlanDailyRate = newMinor / 100 / (newBillingCycle === 'monthly' ? 30 : 365);
	// Round the credit once in minor units, then subtract integers.
	const creditMinor = subscription.status === 'trial' ? 0 : Math.round(oldMinor * daysRemaining / totalDays);
	const creditAmount = creditMinor / 100;
	const chargeAmount = Math.max(0, newMinor - creditMinor) / 100;

	return {
		proratedAmount: chargeAmount,
		daysUsed,
		daysRemaining,
		oldPlanDailyRate,
		newPlanDailyRate,
		creditAmount,
		chargeAmount,
	};
}

// ============================================
// Check Expired Subscriptions
// ============================================

/**
 * Check for expired subscriptions and update their status
 * This function should be called by a cron job every hour
 * 
 * @returns Number of subscriptions updated
 */
export async function checkExpiredSubscriptions(): Promise<number> {
	try {
		console.log('[Subscription Manager] Checking expired subscriptions...');

		const expiredSubscriptions = await getExpiredSubscriptions();

		if (expiredSubscriptions.length === 0) {
			console.log('[Subscription Manager] No expired subscriptions found');
			return 0;
		}

		let updatedCount = 0;

		for (const subscription of expiredSubscriptions) {
			try {
				// Update subscription status to expired
				await updateMerchantSubscription(subscription.id, {
					status: 'expired',
				});

				// Update merchant subscription status
				await updateMerchantSubscriptionStatus(subscription.merchantId, 'expired');

				// Send notification to merchant
				await sendExpiryNotification(subscription.merchantId, 'expired');

				updatedCount++;
				console.log(`[Subscription Manager] Subscription ${subscription.id} marked as expired`);
			} catch (error) {
				console.error(`[Subscription Manager] Error updating subscription ${subscription.id}:`, error);
			}
		}

		console.log(`[Subscription Manager] Updated ${updatedCount} expired subscriptions`);
		return updatedCount;
	} catch (error) {
		console.error('[Subscription Manager] Error checking expired subscriptions:', error);
		throw error;
	}
}

// ============================================
// Send Expiry Reminders
// ============================================

/**
 * Send expiry reminders to merchants whose subscriptions are expiring soon
 * This function should be called by a cron job daily
 * 
 * @param daysBefore - Number of days before expiry to send reminder (7, 3, or 1)
 * @returns Number of reminders sent
 */
export async function sendExpiryReminders(daysBefore: number): Promise<number> {
	try {
		console.log(`[Subscription Manager] Sending ${daysBefore}-day expiry reminders...`);

		const expiringSubscriptions = await getExpiringSubscriptions(daysBefore);

		if (expiringSubscriptions.length === 0) {
			console.log(`[Subscription Manager] No subscriptions expiring in ${daysBefore} days`);
			return 0;
		}

		let sentCount = 0;

		for (const subscription of expiringSubscriptions) {
			try {
				await sendExpiryNotification(subscription.merchantId, 'reminder', daysBefore);
				sentCount++;
				console.log(`[Subscription Manager] Reminder sent to merchant ${subscription.merchantId}`);
			} catch (error) {
				console.error(`[Subscription Manager] Error sending reminder to merchant ${subscription.merchantId}:`, error);
			}
		}

		console.log(`[Subscription Manager] Sent ${sentCount} expiry reminders`);
		return sentCount;
	} catch (error) {
		console.error('[Subscription Manager] Error sending expiry reminders:', error);
		throw error;
	}
}

// ============================================
// Send Expiry Notification
// ============================================

async function sendExpiryNotification(
	merchantId: number,
	type: 'reminder' | 'expired',
	daysBefore?: number
): Promise<void> {
	try {
		// Get merchant details
		const merchant = await getMerchantById(merchantId);
		if (!merchant || !merchant.phone) {
			console.warn(`[Subscription Manager] Merchant ${merchantId} has no phone number`);
			return;
		}

		// Get WhatsApp connection
		const whatsappConnection = await getWhatsappConnectionByMerchantId(merchantId);
		if (!whatsappConnection) {
			console.warn(`[Subscription Manager] Merchant ${merchantId} has no WhatsApp connection`);
			return;
		}

		// Prepare message
		let message = '';
		if (type === 'reminder') {
			message = `⏰ تنبيه: اشتراكك في ساري سينتهي خلال ${daysBefore} ${daysBefore === 1 ? 'يوم' : 'أيام'}.\n\nلتجديد اشتراكك والاستمرار في استخدام الخدمة، يرجى زيارة لوحة التحكم.\n\nشكراً لاستخدامك ساري! 🌟`;
		} else {
			message = `⚠️ انتهى اشتراكك في ساري.\n\nلتجديد اشتراكك واستعادة الوصول إلى جميع الميزات، يرجى زيارة لوحة التحكم.\n\nنحن هنا لمساعدتك! 💙`;
		}

		// Send WhatsApp message
		// TODO: Implement WhatsApp notification
		// await sendWhatsAppMessage(whatsappConnection.instanceId, whatsappConnection.token, merchant.phone, message);

		console.log(`[Subscription Manager] ${type} notification sent to merchant ${merchantId}`);
	} catch (error) {
		console.error(`[Subscription Manager] Error sending notification to merchant ${merchantId}:`, error);
		throw error;
	}
}

// ============================================
// Auto Renew Subscriptions
// ============================================

/**
 * Automatically renew subscriptions that have auto-renewal enabled
 * This function should be called by a cron job daily
 * 
 * @returns Object with success and failure counts
 */
export async function autoRenewSubscriptions(): Promise<{ success: number; failed: number }> {
	try {
		console.log('[Subscription Manager] Processing governed renewal reminders...');

		// Detect active subscriptions expiring within 3 days (<= 3 days & on expiry day)
		const expiringSubscriptions = await getExpiringSubscriptions(3);
		const autoRenewSubscriptions = expiringSubscriptions.filter(
			s => s.status === 'active' && Boolean(s.autoRenew)
		);

		if (autoRenewSubscriptions.length === 0) {
			console.log('[Subscription Manager] No subscriptions due for renewal reminder');
			return { success: 0, failed: 0 };
		}

		let successCount = 0;
		let failedCount = 0;
		const pool = await getPool();
		const plansUrl = buildPublicUrl('/merchant/subscription/plans');

		for (const subscription of autoRenewSubscriptions) {
			try {
				const plan = await getSubscriptionPlanById(subscription.planId!);
				if (!plan) {
					throw new Error('Plan not found');
				}

				const merchant = await getMerchantById(subscription.merchantId);
				if (!merchant) {
					throw new Error('Merchant not found');
				}

				const endMs = new Date(subscription.endDate).getTime();
				const daysRemaining = Math.max(0, Math.ceil((endMs - Date.now()) / 86_400_000));
				const reminderStage = daysRemaining === 0 ? 'expiry_day' : 'three_day_window';
				const cycleKey = new Date(endMs).toISOString().slice(0, 10);
				const idempotencyKey = `sub-renewal:${subscription.id}:${reminderStage}:${cycleKey}`;

				// Idempotency guard: never spam the same merchant within the same reminder stage & cycle
				if (pool) {
					const [existingDeliveries] = await pool.execute<any[]>(
						`SELECT id FROM whatsapp_message_deliveries
						  WHERE merchant_id = ? AND idempotency_key = ?
						  LIMIT 1`,
						[subscription.merchantId, idempotencyKey],
					);
					if (Array.isArray(existingDeliveries) && existingDeliveries.length > 0) {
						continue;
					}
				}

				const rawPrice = subscription.billingCycle === 'monthly'
					? plan.monthlyPrice
					: plan.yearlyPrice;
				const amount = parseFloat(String(rawPrice ?? ''));
				if (!Number.isFinite(amount) || amount <= 0) {
					console.warn(`[Subscription Manager] Skipping renewal reminder for subscription ${subscription.id}: invalid ${subscription.billingCycle} price (${String(rawPrice)})`);
					failedCount++;
					continue;
				}

				// Create pending renewal transaction only if none exists in the current 7-day cycle; never silently charge cards
				let hasPendingTx = false;
				if (pool) {
					const [pendingTx] = await pool.execute<any[]>(
						`SELECT id FROM payment_transactions
						  WHERE merchant_id = ? AND subscription_id = ? AND type = 'renewal' AND status = 'pending'
						    AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
						  LIMIT 1`,
						[subscription.merchantId, subscription.id],
					);
					hasPendingTx = Array.isArray(pendingTx) && pendingTx.length > 0;
				}
				if (!hasPendingTx) {
					await createPaymentTransaction({
						merchantId: subscription.merchantId,
						subscriptionId: subscription.id,
						type: 'renewal',
						amount: amount.toFixed(2),
						currency: plan.currency,
						status: 'pending',
						paymentMethod: 'tap',
						metadata: JSON.stringify({
							autoRenewal: true,
							billingCycle: subscription.billingCycle,
							cycleKey,
							reminderStage,
							plansUrl,
						}),
					});
				}

				const reminderMessage = daysRemaining === 0
					? `تنبيه تجديد الاشتراك (${plan.name}): ينتهي اشتراكك اليوم.\nيرجى إتمام التجديد عبر بوابة الدفع في صفحة الباقات:\n${plansUrl}`
					: `تنبيه تجديد الاشتراك (${plan.name}): يتبقى ${daysRemaining} يوم/أيام على انتهاء اشتراكك.\nيمكنك إتمام التجديد بأمان من صفحة الباقات:\n${plansUrl}`;

				let delivered = false;
				if (merchant.phone) {
					const primaryInstance = await getPrimaryWhatsAppInstance(subscription.merchantId).catch(() => null);
					if (primaryInstance && primaryInstance.status === 'active') {
						const { sendMerchantWhatsApp } = await import('../channels/whatsapp/service');
						const sendResult = await sendMerchantWhatsApp({
							merchantId: subscription.merchantId,
							instanceRecordId: primaryInstance.id,
							idempotencyKey,
							kind: 'text',
							to: merchant.phone,
							text: reminderMessage,
						});
						delivered = Boolean((sendResult as { accepted?: boolean } | null)?.accepted);
					}
				}

				if (delivered) {
					console.log(`[Subscription Manager] Governed renewal reminder sent for subscription ${subscription.id} (${reminderStage})`);
					successCount++;
				} else {
					console.warn(`[Subscription Manager] Renewal reminder not delivered for subscription ${subscription.id} (missing phone/instance or unaccepted delivery)`);
					failedCount++;
				}
			} catch (error) {
				console.error(`[Subscription Manager] Error processing renewal reminder for subscription ${subscription.id}:`, error);
				failedCount++;

				try {
					await sendAutoRenewalFailureNotification(subscription.merchantId);
				} catch (notifError) {
					console.error(`[Subscription Manager] Error sending failure notification:`, notifError);
				}
			}
		}

		console.log(`[Subscription Manager] Governed renewal reminders completed: ${successCount} success, ${failedCount} failed`);
		return { success: successCount, failed: failedCount };
	} catch (error) {
		console.error('[Subscription Manager] Error processing auto-renewals:', error);
		throw error;
	}
}

// ============================================
// Send Auto-Renewal Failure Notification
// ============================================

async function sendAutoRenewalFailureNotification(merchantId: number): Promise<void> {
	try {
		// Get merchant details
		const merchant = await getMerchantById(merchantId);
		if (!merchant || !merchant.phone) {
			return;
		}

		// Get WhatsApp connection
		const whatsappConnection = await getWhatsappConnectionByMerchantId(merchantId);
		if (!whatsappConnection) {
			return;
		}

		// Prepare message
		const message = `⚠️ فشل تجديد اشتراكك تلقائياً.\n\nيرجى تحديث معلومات الدفع في لوحة التحكم لتجديد اشتراكك.\n\nإذا كنت بحاجة إلى مساعدة، نحن هنا من أجلك! 💙`;

		// Send WhatsApp message
		// TODO: Implement WhatsApp notification
		// await sendWhatsAppMessage(whatsappConnection.instanceId, whatsappConnection.token, merchant.phone, message);
	} catch (error) {
		console.error(`[Subscription Manager] Error sending auto-renewal failure notification:`, error);
	}
}

// ============================================
// Calculate Days Remaining
// ============================================

/**
 * Calculate days remaining in a subscription
 * 
 * @param endDate - Subscription end date
 * @returns Number of days remaining (0 if expired)
 */
export function calculateDaysRemaining(endDate: string | Date): number {
	const now = new Date();
	const end = new Date(endDate);
	const diff = end.getTime() - now.getTime();
	const days = Math.ceil(diff / (1000 * 60 * 60 * 24));
	return Math.max(0, days);
}

// ============================================
// Check if Subscription is Active
// ============================================

/**
 * Check if a subscription is currently active
 * 
 * @param subscription - Subscription object
 * @returns True if subscription is active
 */
export function isSubscriptionActive(subscription: any): boolean {
	if (!subscription) {
		return false;
	}

	if (subscription.status === 'cancelled' || subscription.status === 'expired') {
		return false;
	}

	const now = new Date();
	const endDate = new Date(subscription.endDate);

	return now <= endDate;
}
