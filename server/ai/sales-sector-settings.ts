import { z } from 'zod';
import { getPool } from '../db/connection';
import { checkoutTransaction } from './checkout-agreements';
import { tenantSalesGuide, merchantSectorDetail, type MerchantSectorDetail, salesSectorPlaybooks, salesVoiceDialect } from '../../shared/sales-sector-playbooks';

export const salesSectorSelectionSchema = z.string().max(64).refine(value => salesSectorPlaybooks.some(p => p.id === value), 'Unknown sales sector');
export async function getSalesSectorSettings(merchantId: number) {
  z.number().int().positive().parse(merchantId);
  const pool = await getPool(); if (!pool) throw new Error('Sales settings unavailable');
  const [rows] = await pool.execute<any[]>('SELECT playbook_id, sector_detail, voice_dialect, revision FROM ai_sales_sector_settings WHERE merchant_id = ?', [merchantId]);
  return { merchantId, ...tenantSalesGuide(rows[0]?.playbook_id ?? 'general', rows[0]?.sector_detail), revision: rows[0]?.revision ?? 0,
    voiceDialect: salesVoiceDialect.nullable().parse(rows[0]?.voice_dialect ?? null) };
}

export async function updateSalesSectorSettings(input: { merchantId: number; actorUserId: number; playbookId: string; detail?: MerchantSectorDetail | null; voiceDialect?: z.infer<typeof salesVoiceDialect> | null; expectedRevision: number }) {
  const parsed = z.object({ merchantId: z.number().int().positive(), actorUserId: z.number().int().positive(),
    playbookId: salesSectorSelectionSchema, detail: merchantSectorDetail.nullable().optional(), voiceDialect: salesVoiceDialect.nullable().optional(), expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
  return checkoutTransaction(async connection => {
    // Parent lock serializes first insertion and subsequent CAS without gap-lock deadlocks.
    const [merchant] = await connection.execute<any[]>('SELECT id FROM merchants WHERE id = ? FOR UPDATE', [parsed.merchantId]);
    if (merchant.length !== 1) throw new Error('Merchant unavailable');
    const [rows] = await connection.execute<any[]>('SELECT revision, sector_detail, voice_dialect FROM ai_sales_sector_settings WHERE merchant_id = ?', [parsed.merchantId]);
    const revision = rows[0]?.revision ?? 0;
    if (revision !== parsed.expectedRevision) throw new Error('Sales settings changed');
    const savedDetail = rows[0]?.sector_detail;
    let detail = parsed.detail === undefined ? savedDetail : parsed.detail;
    if (parsed.detail && parsed.detail.qualificationPolicy === undefined && savedDetail) {
      const previous = merchantSectorDetail.parse(typeof savedDetail === 'string' ? JSON.parse(savedDetail) : savedDetail);
      if (previous.qualificationPolicy) detail = { ...parsed.detail, qualificationPolicy: previous.qualificationPolicy };
    }
    const guide = tenantSalesGuide(parsed.playbookId, detail);
    const voice = parsed.voiceDialect === undefined ? rows[0]?.voice_dialect ?? null : parsed.voiceDialect;
    await connection.execute(`INSERT INTO ai_sales_sector_settings (merchant_id, playbook_id, revision, updated_by, sector_detail, voice_dialect)
      VALUES (?, ?, 1, ?, ?, ?) ON DUPLICATE KEY UPDATE playbook_id = VALUES(playbook_id), revision = revision + 1,
      updated_by = VALUES(updated_by), sector_detail = VALUES(sector_detail), voice_dialect=VALUES(voice_dialect), updated_at = UTC_TIMESTAMP(3)`,
      [parsed.merchantId, parsed.playbookId, parsed.actorUserId, guide.detail ? JSON.stringify(guide.detail) : null, voice]);
    return { revision: revision + 1, ...guide, voiceDialect: voice };
  });
}
