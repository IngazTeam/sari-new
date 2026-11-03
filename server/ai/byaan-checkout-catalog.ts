import type { PoolConnection } from 'mysql2/promise';
import { databaseTimeEpoch } from '../db/time';
import { verifiedProductMoney } from '../../shared/product-money';
import { policyArtifactDigest as digest } from './learning-policy-evaluation-bundle';
import { currentByaanCourse } from './byaan-enrollment-agreements';

/** Typed catalog identity; quote and checkout remain authoritative in Byaan. */
export async function currentByaanCheckoutTarget(c:PoolConnection,merchantId:number,productId:number) {
  const [rows] = await c.execute<any[]>(`SELECT p.*,UTC_TIMESTAMP(3) AS checked_at,b.verified_at AS connection_verified_at
    FROM products p JOIN byaan_connections b ON b.merchant_id=p.merchantId WHERE p.id=? AND p.merchantId=? FOR SHARE`,[productId,merchantId]);
  const p=rows[0], match=/^byaan:(program|product):([1-9][0-9]{0,14})$/.exec(p?.sallaProductId || '');
  if(!match) return currentByaanCourse(c,merchantId,productId);
  if(rows.length!==1 || p.isActive!==1 || p.status!=='active' || p.has_variants!==0 || p.registration_open!==1
    || (match[1]==='program' ? p.product_type!=='service' : !['digital','physical'].includes(p.product_type))) throw Error('Catalog target unavailable');
  const now=databaseTimeEpoch(p.checked_at),synced=databaseTimeEpoch(p.lastSyncedAt),verified=databaseTimeEpoch(p.connection_verified_at);
  if(![now,synced,verified].every(Number.isFinite) || synced<verified || synced<now-86400000 || synced>now+300000) throw Error('Catalog target stale');
  if(p.track_inventory===1 && (!Number.isSafeInteger(p.stock) || p.stock<1)) throw Error('Catalog target unavailable');
  const price=verifiedProductMoney({price:p.price,priceUnit:p.price_unit,currency:p.currency});
  const name=p.nameAr || p.name;
  if(price.currency!=='SAR' || typeof name!=='string' || !name.trim() || name.length>255) throw Error('Catalog target invalid');
  return {productId,courseId:match[2],targetType:match[1] as 'program'|'product',name,priceMinor:price.minor,currency:'SAR' as const,startsAt:null,endsAt:null,
    catalogDigest:digest({reference:p.sallaProductId,name:p.name,nameAr:p.nameAr,price:p.price,priceUnit:p.price_unit,currency:p.currency,synced,stock:p.stock,type:p.product_type})};
}
