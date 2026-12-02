import {loadLoyaltySalesEvidence} from '../loyalty/sales-evidence';
import {loadSalesPromotionEvidence} from './promotion-evidence-source';
import {selectSalesCart} from './cart-sales-evidence';
/** Fast-path sales context: fresh offers, cart and loyalty scoped to the current customer. */

import {
  getAbandonedCartsByMerchantId,
  getDiscountCodesByMerchantId,
  getOrdersByCustomerPhone,
  getProductsByMerchantId,
} from '../db';
import { buildCrossSellSuggestions, type SalesArsenal } from './sales-arsenal';
import { filterProductsAvailableForSale } from './product-availability';
import { selectSalesDiscounts } from './sales-offer-evidence';

/** Fresh customer-specific facts on every turn. Mutable offers and loyalty are never session authority. */
export async function loadLightweightArsenal(
  merchantId: number,
  customerPhone: string,
): Promise<SalesArsenal> {
  // Build lightweight arsenal from DB
  const arsenal: SalesArsenal = {
    activePromotions: [],
    activeDiscounts: [],
    loyaltyPoints: 0,
    loyaltyTier: null,
    availableRewards: [],
    abandonedCart: null,
    bestSellers: [],
    totalProducts: 0,
    crossSellSuggestions: [],
    upcomingBookings: [],
    availableServices: [],
  };

  try {
    arsenal.activePromotions = await loadSalesPromotionEvidence(merchantId);
  } catch { /* An unavailable source is not evidence of an offer. */ }

  try {
    // 1. Active discount codes (most critical for sales)
    const discounts = await getDiscountCodesByMerchantId(merchantId);
    arsenal.activeDiscounts = selectSalesDiscounts(discounts, { merchantId, customerPhone });
  } catch { /* discounts table may not exist */ }

  try {
    // 2. Abandoned cart for this customer
    const carts = await getAbandonedCartsByMerchantId(merchantId);
    arsenal.abandonedCart = selectSalesCart(carts,{merchantId,customerPhone});
  } catch { /* silent */ }

  try {
    // 3. Loyalty points (lightweight — points and tier only)
    Object.assign(arsenal,await loadLoyaltySalesEvidence(merchantId,customerPhone));
  } catch { /* loyalty may not be set up */ }

  try {
    // 4. Active best-sellers & cross-sell suggestions (safe fallback to [])
    const products = filterProductsAvailableForSale(await getProductsByMerchantId(merchantId));
    arsenal.totalProducts = products.length;
    arsenal.bestSellers = products
      .slice(0, 3)
      .map((p: any) => ({ name: p.name, price: p.priceUnit === 'minor' ? p.price / 100 : 0 }));
    if (products.length > 0) {
      try {
        const recentOrders = await getOrdersByCustomerPhone(merchantId, customerPhone, 3);
        const purchasedNames = (recentOrders || []).flatMap((o: any) => {
          try {
            const items = typeof o.items === 'string' ? JSON.parse(o.items) : o.items;
            return Array.isArray(items) ? items.map((i: any) => i?.name || i?.productName).filter(Boolean) : [];
          } catch {
            return [];
          }
        });
        if (purchasedNames.length > 0) {
          arsenal.crossSellSuggestions = buildCrossSellSuggestions(purchasedNames, products);
        }
      } catch { /* silent */ }
    }
  } catch { /* silent */ }

  return arsenal;
}

/**
 * Invalidate cache for a specific customer (e.g., after purchase).
 */
export function invalidateLightArsenal(merchantId: number, customerPhone: string): void {
  // Compatibility hook: reads are already fresh; no customer facts are cached.
}
