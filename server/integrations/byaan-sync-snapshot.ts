import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PoolConnection } from 'mysql2/promise';
import { getPool } from '../db';
import { assertRuntimeSchema } from '../db/schema-readiness';
import { encryptSecret, decryptSecret, isEncryptedSecret } from '../security/secrets';
import { syncExternalProducts } from './product-source-sync';
import { syncTrainees, syncByaanFaqs } from './byaan';

const identity = { snapshotId: z.string().regex(/^[a-f0-9]{64}$/), totalChunks: z.number().int().min(1).max(50), totalItems: z.number().int().min(1).max(25000) };
const request = z.discriminatedUnion('action', [
  z.object({ ...identity, action: z.literal('chunk'), index: z.number().int().min(0).max(49), items: z.array(z.record(z.string(), z.unknown())).min(1).max(500) }).strict(),
  z.object({ ...identity, action: z.literal('finalize') }).strict(),
]);
const resources = ['products', 'trainees', 'faqs'] as const;
type Resource = typeof resources[number];
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class ByaanSnapshotError extends Error {
  constructor(readonly status: number = 409) { super('Snapshot is incomplete, changed or unavailable'); }
}

/** Bounded background purge; keep the identity tombstone to reject stale replay. */
export async function purgeExpiredByaanSnapshots() {
  await assertRuntimeSchema('Byaan snapshot retention', [{table: 'byaan_sync_snapshots'}, {table: 'byaan_sync_snapshot_chunks'}]);
  const pool = await getPool(); if (!pool) return 0;
  const [rows]: any = await pool.execute("SELECT merchant_id,resource,snapshot_id FROM byaan_sync_snapshots WHERE status IN ('collecting','superseded') AND expires_at<UTC_TIMESTAMP(3) ORDER BY expires_at LIMIT 25");
  let count=0;
  for (const row of rows) {
    const tx=await pool.getConnection();
    try {
      await tx.beginTransaction();
      await tx.execute('SELECT id FROM merchants WHERE id=? FOR UPDATE',[row.merchant_id]);
      const key=[row.merchant_id,row.resource,row.snapshot_id];
      const [result]: any=await tx.execute("UPDATE byaan_sync_snapshots SET status='expired' WHERE merchant_id=? AND resource=? AND snapshot_id=? AND status IN ('collecting','superseded') AND expires_at<UTC_TIMESTAMP(3)",key);
      if (result.affectedRows) { await tx.execute('UPDATE byaan_sync_snapshot_chunks SET payload=NULL WHERE merchant_id=? AND resource=? AND snapshot_id=?',key); count++; }
      await tx.commit();
    } catch(error) { await tx.rollback(); throw error; } finally { tx.release(); }
  }
  return count;
}

async function sourceHash(tx: PoolConnection, merchant: number, resource: Resource): Promise<string> {
  const queries = {
    products: "SELECT * FROM products WHERE merchantId=? AND sallaProductId LIKE 'byaan:%' ORDER BY id",
    trainees: 'SELECT * FROM byaan_trainees WHERE merchant_id=? ORDER BY id',
    faqs: 'SELECT * FROM byaan_faqs WHERE merchant_id=? ORDER BY id',
  };
  const [rows] = await tx.execute(queries[resource], [merchant]);
  return digest(rows);
}

/** Chunks remain encrypted and invisible until the complete snapshot commits atomically. */
export async function acceptByaanSnapshot(merchant: number, domain: string, resourceName: string, raw: unknown) {
  if (!Number.isSafeInteger(merchant) || merchant <= 0 || !resources.includes(resourceName as Resource)) throw new ByaanSnapshotError(422);
  const parsed = request.safeParse(raw);
  if (!parsed.success) throw new ByaanSnapshotError(422);
  const input = parsed.data, resource = resourceName as Resource, limit = resource === 'faqs' ? 50 : 500;
  if (input.totalItems > input.totalChunks * limit || input.totalChunks !== Math.ceil(input.totalItems / limit)
      || input.action === 'chunk' && (input.index >= input.totalChunks || input.items.length !== Math.min(limit, input.totalItems - input.index * limit))) throw new ByaanSnapshotError(422);
  await assertRuntimeSchema('Byaan snapshot sync', [{ table: 'byaan_sync_snapshots' }, { table: 'byaan_sync_snapshot_chunks' }]);
  const pool = await getPool(); if (!pool) throw new ByaanSnapshotError(503);
  const tx = await pool.getConnection();
  try {
    await tx.beginTransaction();
    const [merchants]: any = await tx.execute('SELECT m.id FROM merchants m JOIN users u ON u.id=m.userId WHERE m.id=? AND m.status=? AND u.account_status=? FOR UPDATE', [merchant, 'active', 'active']);
    if (!merchants.length) throw new ByaanSnapshotError(403);
    const [connections]: any = await tx.execute('SELECT tenant_domain,api_base_url,webhook_secret,is_active,verified_at FROM byaan_connections WHERE merchant_id=? FOR UPDATE', [merchant]);
    const connection = connections[0];
    if (!connection?.is_active || !connection.verified_at || connection.tenant_domain !== domain) throw new ByaanSnapshotError(403);
    const binding = digest(connection), key = [merchant, resource, input.snapshotId];
    // Expired payloads are never reusable; remove PII on subsequent sync activity.
    await tx.execute("UPDATE byaan_sync_snapshots SET status='expired' WHERE merchant_id=? AND expires_at<UTC_TIMESTAMP(3) AND status<>'committed'", [merchant]);
    await tx.execute("UPDATE byaan_sync_snapshot_chunks c JOIN byaan_sync_snapshots s USING(merchant_id,resource,snapshot_id) SET c.payload=NULL WHERE s.merchant_id=? AND s.status IN ('expired','superseded')", [merchant]);
    let [snapshots]: any = await tx.execute('SELECT * FROM byaan_sync_snapshots WHERE merchant_id=? AND resource=? AND snapshot_id=? FOR UPDATE', key);
    if (!snapshots.length) {
      if (input.action !== 'chunk' || input.index !== 0) throw new ByaanSnapshotError();
      await tx.execute("UPDATE byaan_sync_snapshots SET status='superseded' WHERE merchant_id=? AND resource=? AND status='collecting'", [merchant, resource]);
      await tx.execute('INSERT INTO byaan_sync_snapshots(merchant_id,resource,snapshot_id,binding_hash,source_hash,total_chunks,total_items,expires_at) VALUES(?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 HOUR))', [...key, binding, await sourceHash(tx, merchant, resource), input.totalChunks, input.totalItems]);
      [snapshots] = await tx.execute('SELECT * FROM byaan_sync_snapshots WHERE merchant_id=? AND resource=? AND snapshot_id=?', key);
    }
    const snapshot = snapshots[0];
    if (snapshot.binding_hash !== binding || snapshot.total_chunks !== input.totalChunks || snapshot.total_items !== input.totalItems || !['collecting', 'committed'].includes(snapshot.status)) throw new ByaanSnapshotError();
    if (input.action === 'chunk') {
      const text = JSON.stringify(input.items), bytes = Buffer.byteLength(text), hash = digest(input.items);
      if (bytes > 2 * 1024 * 1024) throw new ByaanSnapshotError(422);
      const [chunks]: any = await tx.execute('SELECT payload_hash FROM byaan_sync_snapshot_chunks WHERE merchant_id=? AND resource=? AND snapshot_id=? AND chunk_index=?', [...key, input.index]);
      if (chunks.length) { if (chunks[0].payload_hash !== hash) throw new ByaanSnapshotError(); }
      else {
        if (snapshot.status !== 'collecting' || snapshot.payload_bytes + bytes > 16 * 1024 * 1024) throw new ByaanSnapshotError(422);
        const encrypted = encryptSecret(text); if (!isEncryptedSecret(encrypted)) throw new ByaanSnapshotError(503);
        await tx.execute('INSERT INTO byaan_sync_snapshot_chunks(merchant_id,resource,snapshot_id,chunk_index,payload_hash,item_count,payload) VALUES(?,?,?,?,?,?,?)', [...key, input.index, hash, input.items.length, encrypted]);
        await tx.execute('UPDATE byaan_sync_snapshots SET payload_bytes=payload_bytes+? WHERE merchant_id=? AND resource=? AND snapshot_id=?', [bytes, ...key]);
      }
      await tx.commit(); return { success: true, snapshotId: input.snapshotId, staged: true, index: input.index };
    }
    if (snapshot.status === 'committed') {
      const result = typeof snapshot.result === 'string' ? JSON.parse(snapshot.result) : snapshot.result;
      await tx.commit(); return result;
    }
    const [chunks]: any = await tx.execute('SELECT * FROM byaan_sync_snapshot_chunks WHERE merchant_id=? AND resource=? AND snapshot_id=? ORDER BY chunk_index', key);
    if (chunks.length !== input.totalChunks || chunks.reduce((sum: number, chunk: any) => sum + chunk.item_count, 0) !== input.totalItems
        || await sourceHash(tx, merchant, resource) !== snapshot.source_hash) throw new ByaanSnapshotError();
    const ids = new Set<string>(); let created = 0, updated = 0;
    for (const [index, chunk] of chunks.entries()) {
      if (index !== chunk.chunk_index) throw new ByaanSnapshotError();
      let items: any[];
      try { items = JSON.parse(decryptSecret(chunk.payload)!); } catch { throw new ByaanSnapshotError(); }
      if (!Array.isArray(items) || digest(items) !== chunk.payload_hash) throw new ByaanSnapshotError();
      for (const item of items) {
        const id = String(item.id ?? '').trim();
        // All snapshot members need explicit, unique identities, including FAQs.
        if (!id || ids.has(id)) throw new ByaanSnapshotError(422); ids.add(id);
      }
      const result = resource === 'products' ? await syncExternalProducts(merchant, items, 'append', 'byaan', tx)
        : resource === 'trainees' ? await syncTrainees(merchant, items as any, 'append', tx)
        : await syncByaanFaqs(merchant, items as any, 'append', tx);
      created += result.created; updated += result.updated;
    }
    const placeholders = Array.from(ids).map(() => '?').join(',');
    const archiveSql = resource === 'products'
      ? `UPDATE products SET isActive=0,status='archived',registration_open=0,lastSyncedAt=NOW(3) WHERE merchantId=? AND sallaProductId LIKE 'byaan:%' AND status<>'archived' AND sallaProductId NOT IN (${placeholders})`
      : resource === 'trainees' ? `UPDATE byaan_trainees SET status='archived',synced_at=NOW() WHERE merchant_id=? AND status='active' AND external_id NOT IN (${placeholders})`
      : `DELETE FROM byaan_faqs WHERE merchant_id=? AND external_id NOT IN (${placeholders})`;
    const [archived]: any = await tx.execute(archiveSql, [merchant, ...Array.from(ids, id => resource === 'products' ? 'byaan:' + id : id)]);
    const result = { success: true, snapshotId: input.snapshotId, finalized: true, count: ids.size, created, updated, archived: archived.affectedRows };
    await tx.execute("UPDATE byaan_sync_snapshots SET status='committed',result=? WHERE merchant_id=? AND resource=? AND snapshot_id=?", [JSON.stringify(result), ...key]);
    await tx.execute('UPDATE byaan_sync_snapshot_chunks SET payload=NULL WHERE merchant_id=? AND resource=? AND snapshot_id=?', key);
    await tx.commit(); return result;
  } catch (error) { await tx.rollback(); throw error; }
  finally { tx.release(); }
}
