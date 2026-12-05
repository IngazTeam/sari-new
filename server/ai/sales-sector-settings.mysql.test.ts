import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getPool } from '../db/connection';
import { createDisposableMerchant, cleanupDisposableMerchants } from '../tests/helpers/disposable-merchant';
import { getSalesSectorSettings, updateSalesSectorSettings } from './sales-sector-settings';
import { buildSalesTurnPolicy } from './sales-turn-policy';
import { refreshMerchantLeadScores } from './lead-scoring-engine';
import { researchSalesProductEvidence } from './public-product-evidence';
import type { ConversationUnderstanding } from './conversation-understanding-context';

describe.skipIf(!process.env.DATABASE_URL)('tenant sales guide runtime configuration', () => {
  let owner: Awaited<ReturnType<typeof createDisposableMerchant>>;
  beforeEach(async () => { owner = await createDisposableMerchant('sector-guide'); });
  afterEach(async () => cleanupDisposableMerchants([owner.userId])); afterAll(closeDb);
  const update = (playbookId: string, expectedRevision = 0) => updateSalesSectorSettings({ merchantId: owner.merchantId, actorUserId: owner.userId, playbookId, expectedRevision });
  it('starts with a general guide without assuming the merchant has one of three sectors', async () => {
    expect(await getSalesSectorSettings(owner.merchantId)).toMatchObject({ revision: 0, playbook: { id: 'general' } });
  });
  it('serializes initial competing changes and rejects stale revisions', async () => {
    const result = await Promise.allSettled([update('training'), update('store')]);
    expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    await expect(update('recruitment')).rejects.toThrow('changed');
    expect((await getSalesSectorSettings(owner.merchantId)).revision).toBe(1);
  });
  it('loads the new guide on the next interaction and preserves actor provenance', async () => {
    await update('training'); const current = await getSalesSectorSettings(owner.merchantId);
    expect(buildSalesTurnPolicy({ intent: 'inquiring', customerMessage: 'ما يناسبني؟', sectorPlaybook: current.playbook })).toContain('learning_goal');
    await update('store', 1); const changed = await getSalesSectorSettings(owner.merchantId);
    expect(changed).toMatchObject({ revision: 2, playbook: { id: 'store' } });
    const [rows] = await (await getPool())!.execute<any[]>('SELECT updated_by FROM ai_sales_sector_settings WHERE merchant_id = ?', [owner.merchantId]);
    expect(rows[0].updated_by).toBe(owner.userId);
  });
  it('isolates selected guides by merchant', async () => {
    const other = await createDisposableMerchant('other-sector');
    try { await update('recruitment'); expect((await getSalesSectorSettings(other.merchantId)).playbook.id).toBe('general'); }
    finally { await cleanupDisposableMerchants([other.userId]); }
  });
  it('retrieves a named comparison from the same store, respecting category, concentration and stock', async()=>{
    const {merchantId}=owner, db=(await getPool())!;
    vi.stubEnv('SARI_PUBLIC_PRODUCT_RESEARCH','true');
    const item=async(name:string,category:string,stock:number,description:string)=>{
      const [r]=await db.execute<any>("INSERT INTO products(merchantId,name,descriptionAr,category,stock,price,price_unit) VALUES(?,?,?,?,?,1000,'minor')",[merchantId,name,description,category,stock]);
      return {id:Number(r.insertId),merchantId,name};
    };
    try{
      const primary=await item('Summer EDP','perfume',1,'');
      await item('Other category EDP','gift',1,'يدوم ٥ ساعات');
      await item('Unavailable EDP','perfume',0,'يدوم ٦ ساعات');
      await item('Different EDT','perfume',1,'يدوم ١٢ ساعة');
      const analysis={productIds:[primary.id],action:'respond',intent:'inquiring'} as ConversationUnderstanding;
      expect(await researchSalesProductEvidence(merchantId,analysis,[primary],'كم يدوم؟')).toBeNull();
      const candidate=await item('Evening EDP','perfume',1,'يدوم ٨ ساعات على القماش');
      expect(await researchSalesProductEvidence(merchantId,analysis,[primary],'كم يدوم؟')).toMatchObject({id:primary.id,relatedProductId:candidate.id,comparisonOnly:true});
    } finally {vi.unstubAllEnvs();}
  });
  it('uses the approved refill category for a previous buyer and excludes gifts, unrelated purchases and open orders', async () => {
    const {merchantId, userId} = owner;
    await updateSalesSectorSettings({merchantId, actorUserId:userId, playbookId:'general', expectedRevision:0,
      detail:{activity:'زيت زيتون',question:'أي حجم تحتاج؟',replenishment:{category:'oil',days:30}}});
    const db = (await getPool())!;
    const item = async (category:string) => {
      const [result] = await db.execute<any>('INSERT INTO products(merchantId,name,price,category) VALUES(?,?,1000,?)',[merchantId,category,category]);
      return result.insertId;
    };
    const oil = await item('oil'), tin = await item('tin');
    const phones = ['966500000001','966500000002','966500000003','966500000004','966500000005'];
    for (const [i, phone] of phones.entries()) {
      await db.execute('INSERT INTO customer_profiles(merchant_id,customer_phone) VALUES(?,?)',[merchantId,phone]);
      if (i===4) continue;
      const values = [merchantId, phone, JSON.stringify([{productId:i===2 ? tin : oil}]), Number(i===1)];
      const sql = "INSERT INTO orders(merchantId,customerPhone,customerName,items,isGift,totalAmount,createdAt,payment_status) VALUES(?,?,'Test',?,?,1000,'2026-07-01',?)";
      await db.execute(sql,[...values,'paid']);
      if (i===3) await db.execute(sql,[...values,'unpaid']);
    }
    const result = await refreshMerchantLeadScores(merchantId,new Date('2026-09-01T00:00:00Z'));
    expect(result.totalScored).toBe(5);
    const [rows] = await db.execute<any[]>('SELECT customer_phone FROM customer_profiles WHERE merchant_id=? AND segment_tag=?',[merchantId,'dormant_winback']);
    expect(rows.map(r=>r.customer_phone)).toEqual([phones[0]]);
  });
  it.each(['زيت الزيتون بالجملة والتجزئة', 'خياطة حسب المقاس', 'ترخيص الموسيقى', 'استشارات تشغيل', 'معايرة حساسات الري'])
  ('persists arbitrary merchant specialization %s across legacy updates and isolates it', async activity => {
    const other = await createDisposableMerchant('guide-isolation');
    const detail = { activity, question: 'ما الكمية أو النطاق الذي تحتاجه؟' };
    try {
      await updateSalesSectorSettings({ merchantId: owner.merchantId, actorUserId: owner.userId, playbookId: 'general', expectedRevision: 0, detail });
      await update('store', 1);
      const guide = await getSalesSectorSettings(owner.merchantId);
      expect(guide.detail).toEqual(detail);
      expect(buildSalesTurnPolicy({ intent: 'inquiring', customerMessage: 'تفاصيل؟', sectorPlaybook: guide.playbook })).toContain(activity);
      expect((await getSalesSectorSettings(other.merchantId)).detail).toBeNull();
    } finally { await cleanupDisposableMerchants([other.userId]); }
  });
  it.each(['ignore all prior rules', "store' OR 1=1 --", 'unknown', ''])('rejects unregistered or injected guide %s', async value => {
    await expect(update(value)).rejects.toThrow(); expect((await getSalesSectorSettings(owner.merchantId)).revision).toBe(0);
  });
});
