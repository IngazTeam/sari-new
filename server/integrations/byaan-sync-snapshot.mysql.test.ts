import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPool, closeDb } from '../db/connection';
import { assertDisposableDatabase, createDisposableMerchant, cleanupDisposableMerchants } from '../tests/helpers/disposable-merchant';
import { acceptByaanSnapshot, purgeExpiredByaanSnapshots } from './byaan-sync-snapshot';
import { syncExternalProducts } from './product-source-sync';

describe.skipIf(!process.env.DATABASE_URL)('Atomic Byaan collection snapshots on isolated MySQL', () => {
  let users: number[], merchants: number[], domains: string[];
  const q = async (sql: string, args: any[] = []): Promise<any> => (await (await getPool())!.execute(sql,args))[0];
  const identity = (items = 501) => ({snapshotId: createHash('sha256').update(randomUUID()).digest('hex'), totalChunks: Math.ceil(items/500), totalItems: items});
  const product = (id: string) => ({id, name:'Synthetic course '+id,price:100,priceUnit:'minor',currency:'SAR'});
  const chunk = (id: ReturnType<typeof identity>, index: number, items: any[]) => ({...id,action:'chunk',index,items});
  const finish = (id: ReturnType<typeof identity>) => ({...id,action:'finalize'});
  const send = (resource: string, value: any, i=0) => acceptByaanSnapshot(merchants[i],domains[i],resource,value);
  beforeEach(async () => {
    assertDisposableDatabase(); expect(new URL(process.env.DATABASE_URL!).port).toBe('33423'); users=[]; merchants=[]; domains=[];
    for (let i=0;i<2;i++) {
      const fixture = await createDisposableMerchant('snapshot'); users.push(fixture.userId); merchants.push(fixture.merchantId);
      domains.push('snapshot-'+randomUUID()+'.example.test');
      await q("INSERT INTO byaan_connections(merchant_id,tenant_domain,api_base_url,webhook_secret,is_active,verified_at,sync_status) VALUES(?,?,?,?,1,UTC_TIMESTAMP(),'active')",[fixture.merchantId,domains[i],'https://'+domains[i]+'/api/sari','synthetic-snapshot-signature-key-only']);
    }
  });
  afterEach(async () => cleanupDisposableMerchants(users));
  afterAll(closeDb);

  it('keeps both merchants isolated, stages 501 products invisibly and finalizes once with preserved native products', async () => {
    for (let i=0;i<2;i++) {
      await syncExternalProducts(merchants[i],[product('old')],'replace','byaan');
      await syncExternalProducts(merchants[i],[product('native')],'append','api');
      const id=identity(), first=chunk(id,0,Array.from({length:500},(_,n)=>product(String(n)))), last=chunk(id,1,[product('500')]);
      await send('products',first,i); await send('products',first,i);
      const [staged]=await q('SELECT payload FROM byaan_sync_snapshot_chunks WHERE merchant_id=?',[merchants[i]]);
      expect(staged.payload.startsWith('enc:v1:')).toBe(true); expect(staged.payload).not.toContain('Synthetic');
      expect((await q('SELECT id FROM products WHERE merchantId=?',[merchants[i]])).length).toBe(2);
      await expect(send('products',finish(id),i)).rejects.toMatchObject({status:409});
      await send('products',last,i);
      const receipt=await send('products',finish(id),i); expect(receipt).toMatchObject({success:true,finalized:true,count:501,archived:1});
      expect(await send('products',finish(id),i)).toEqual(receipt);
      expect((await q("SELECT id FROM products WHERE merchantId=? AND isActive=1",[merchants[i]])).length).toBe(502);
      expect((await q('SELECT payload FROM byaan_sync_snapshot_chunks WHERE merchant_id=?',[merchants[i]])).every((r:any)=>r.payload===null)).toBe(true);
    }
  });
  it('rejects changed chunk bytes and cross-merchant finalization', async () => {
    const id=identity(); await send('products',chunk(id,0,Array.from({length:500},(_,n)=>product(String(n)))));
    await expect(send('products',chunk(id,0,Array.from({length:500},(_,n)=>product('changed-'+n))))).rejects.toMatchObject({status:409});
    await expect(send('products',finish(id),1)).rejects.toMatchObject({status:409});
    await expect(acceptByaanSnapshot(merchants[0],domains[1],'products',finish(id))).rejects.toMatchObject({status:403});
  });
  it('rolls back the first page if the final page contains an invalid product', async () => {
    const id=identity(); await send('products',chunk(id,0,Array.from({length:500},(_,n)=>product(String(n)))));
    await send('products',chunk(id,1,[{...product('500'),price:-1}]));
    await expect(send('products',finish(id))).rejects.toThrow();
    expect(await q('SELECT id FROM products WHERE merchantId=?',[merchants[0]])).toHaveLength(0);
    expect((await q('SELECT status FROM byaan_sync_snapshots WHERE merchant_id=?',[merchants[0]]))[0].status).toBe('collecting');
  });
  it('does not overwrite source edits or a changed connection during collection', async () => {
    const id=identity(); await send('products',chunk(id,0,Array.from({length:500},(_,n)=>product(String(n)))));
    await send('products',chunk(id,1,[product('500')]));
    await syncExternalProducts(merchants[0],[product('newer')],'append','byaan');
    await expect(send('products',finish(id))).rejects.toMatchObject({status:409});
    await q('UPDATE byaan_connections SET webhook_secret=? WHERE merchant_id=?',['rotated',merchants[0]]);
    await expect(send('products',finish(id))).rejects.toMatchObject({status:409});
    expect((await q('SELECT name FROM products WHERE merchantId=?',[merchants[0]])).map((r:any)=>r.name)).toEqual(['Synthetic course newer']);
  });
  it('supersedes older snapshots and rejects expired or duplicate identities', async () => {
    const id=identity(), newer=identity(), items=Array.from({length:500},(_,n)=>product(String(n)));
    await send('products',chunk(id,0,items)); await send('products',chunk(newer,0,items));
    await expect(send('products',chunk(id,1,[product('500')]))).rejects.toMatchObject({status:409});
    await send('products',chunk(newer,1,[product('0')]));
    await expect(send('products',finish(newer))).rejects.toMatchObject({status:422});
    await q('UPDATE byaan_sync_snapshots SET expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE merchant_id=?',[merchants[0]]);
    expect(await purgeExpiredByaanSnapshots()).toBe(2);
    expect((await q('SELECT payload FROM byaan_sync_snapshot_chunks WHERE merchant_id=?',[merchants[0]])).every((r:any)=>r.payload===null)).toBe(true);
    await expect(send('products',chunk(newer,0,items))).rejects.toMatchObject({status:409});
    expect(await q('SELECT id FROM products WHERE merchantId=?',[merchants[0]])).toHaveLength(0);
  });
  it.each(['trainees','faqs'])('atomically finalizes %s using existing validators and preserves the other merchant', async resource => {
    const size=resource==='faqs'?50:500, id={...identity(size+1),totalChunks:2};
    const make=(n:number)=>resource==='faqs'?{id:String(n),question:'Question '+n,answer:'Answer '+n}:{id:String(n),name:'Trainee '+n,email:'person'+n+'@example.test',enrolledCourses:[]};
    await send(resource,chunk(id,0,Array.from({length:size},(_,n)=>make(n))));
    expect(await q('SELECT id FROM '+(resource==='faqs'?'byaan_faqs':'byaan_trainees')+' WHERE merchant_id=?',[merchants[0]])).toHaveLength(0);
    await send(resource,chunk(id,1,[make(size)]));
    expect(await send(resource,finish(id))).toMatchObject({finalized:true,count:size+1});
    expect(await q('SELECT id FROM '+(resource==='faqs'?'byaan_faqs':'byaan_trainees')+' WHERE merchant_id=?',[merchants[1]])).toHaveLength(0);
  });
  it('rejects inflated counts, unknown fields and unsupported resources before staging', async () => {
    await expect(send('products',{...identity(),action:'finalize',totalChunks:51})).rejects.toMatchObject({status:422});
    await expect(send('products',{...finish(identity()),merchant_id:merchants[1]})).rejects.toMatchObject({status:422});
    await expect(send('secrets',finish(identity()))).rejects.toMatchObject({status:422});
  });
  it('accepts the real Byaan serializer and v2 signer over loopback HTTP for both local tenant identities', async () => {
    process.env.BYAAN_PLATFORM_KEY='synthetic-snapshot-platform-key-only';
    const express=(await import('express')).default;
    const {sariPlatformRouter}=await import('../api/rest');
    const app=express();
    app.use(express.json({limit:'2mb',verify:(req:any,_res,body)=>{req.rawBody=Buffer.from(body);}}));
    app.use('/api/v1/platform',sariPlatformRouter);
    const server=http.createServer(app); await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=(server.address() as any).port;
    try {
      for (const [index,label] of ['a','b'].entries()) {
        const payloads=JSON.parse(execFileSync(process.env.CRM_PILOT_PHP_BINARY!,['tests/e2e/tenant-crm-pilot/snapshot-contract.php'],{
          cwd:'C:/Users/ingaz/Herd/byaan-v2',input:JSON.stringify({domain:domains[index],label}),encoding:'utf8',maxBuffer:4*1024*1024,
        }));
        const sendHttp=(r:any,headers=r.headers)=>fetch('http://127.0.0.1:'+port+r.path,{method:'POST',body:r.body,headers:{...headers,'X-Platform-Key':process.env.BYAAN_PLATFORM_KEY!}});
        const bad=await sendHttp(payloads[0],{...payloads[0].headers,'X-Sari-Signature':'sha256='+'0'.repeat(64)}); expect(bad.status).toBe(401);
        for (const [page,r] of payloads.entries() as any) {
          const response=await sendHttp(r); expect(response.status).toBe(200);
          const body:any=await response.json();
          expect(body.success).toBe(true);
          if(page<2) {expect(body.staged).toBe(true); expect(await q('SELECT id FROM products WHERE merchantId=?',[merchants[index]])).toHaveLength(0);}
          else {expect(body.finalized).toBe(true); expect(body.count).toBe(501);}
        }
        expect((await sendHttp(payloads[2])).status).toBe(409);
        expect(await q('SELECT id FROM products WHERE merchantId=?',[merchants[index]])).toHaveLength(501);
      }
    } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
  },120000);

});
