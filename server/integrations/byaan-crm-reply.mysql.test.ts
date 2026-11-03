import {randomUUID,createHash} from 'node:crypto';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
const provider=vi.hoisted(()=>({send:vi.fn()}));
vi.mock('../channels/whatsapp/providers',()=>({getWhatsAppProvider:()=>({send:provider.send})}));
import {getPool,closeDb} from '../db/connection';
import {assertDisposableDatabase,createDisposableMerchant,cleanupDisposableMerchants} from '../tests/helpers/disposable-merchant';
import {encryptSecret,isEncryptedSecret} from '../security/secrets';
import {configureCrmBridge,executeCrmCommand,collectCrmConversation,crmCapabilities} from './byaan-crm-bridge';
import {enqueueCrmReply,runCrmReplyBatch,pruneCrmReplyBodies} from './byaan-crm-reply';
import {createMessage} from '../db';
import {sendMerchantWhatsApp} from '../channels/whatsapp/service';

describe.skipIf(!process.env.DATABASE_URL)('Byaan reviewed reply channel',()=>{
  let f:Awaited<ReturnType<typeof createDisposableMerchant>>,conversation:number,binding:string,anchor:number,instance:number;
  const q=async(sql:string,args:any[]=[]):Promise<any>=>(await (await getPool())!.execute(sql,args))[0];
  const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
  const input=()=>({request_id:randomUUID(),binding_version:binding,conversation_id:`conv_${conversation}`,actor_key:'a'.repeat(64),
    ownership_version:2,message_id:anchor,text:'تفاصيل الدورة من المندوب.',body_digest:hash('تفاصيل الدورة من المندوب.'),reviewed:true});
  const rows=()=>q('SELECT * FROM byaan_crm_replies WHERE merchant_id=?',[f.merchantId]);
  const callback=vi.fn(async(request:any)=>{const data=JSON.parse(request.body.toString());return {status:200,data:{...data,...(data.outcome?{applied:true}:{allowed:true})}};});
  beforeEach(async()=>{
    assertDisposableDatabase();f=await createDisposableMerchant('crm-reply');binding=randomUUID();
    await q("INSERT INTO byaan_connections (merchant_id,tenant_domain,api_base_url,webhook_secret,is_active,sync_status,verified_at) VALUES (?,?,?,?,1,'active',UTC_TIMESTAMP())",
      [f.merchantId,`crm-${f.merchantId}.example.test`,`https://crm-${f.merchantId}.example.test/api/sari`,encryptSecret('synthetic-crm-reply-local-signing-material')]);
    conversation=(await q("INSERT INTO conversations (merchantId,customerPhone,status) VALUES (?,'966500000071','active')",[f.merchantId])).insertId;
    instance=(await q("INSERT INTO whatsapp_instances (merchant_id,instance_id,token,provider,status,is_primary,api_url) VALUES (?,?,'fixture','mock','active',1,'https://api.green-api.com')",[f.merchantId,`crm-${f.merchantId}`])).insertId;
    await configureCrmBridge(f.merchantId,{enabled:true,binding_version:binding,contract:'sari-crm/1',configuration_id:randomUUID(),expected_revision:0});
    anchor=(await createMessage({conversationId:conversation,direction:'incoming',senderType:'customer',messageType:'text',content:'أرسل تفاصيل الدورة.',crmPurpose:'sales'}))!.id;
    await executeCrmCommand(f.merchantId,{command_id:randomUUID(),binding_version:binding,conversation_id:`conv_${conversation}`,action:'takeover',expected_version:1,last_message_id:anchor,reviewed:true});
    callback.mockClear();provider.send.mockReset().mockResolvedValue({accepted:true,status:'sent',providerMessageId:`crm-${f.merchantId}`});
  });
  afterEach(async()=>{await q('DELETE FROM byaan_crm_streams WHERE merchant_id=?',[f.merchantId]);await cleanupDisposableMerchants([f.userId]);});afterAll(closeDb);
  it('queues an encrypted reviewed reply, sends once through the existing channel and projects one message',async()=>{
    expect((await crmCapabilities(f.merchantId)).capabilities.crm_replies).toBe(true);
    const data=input();expect(await enqueueCrmReply(f.merchantId,data)).toMatchObject({status:'queued'});
    expect(isEncryptedSecret((await rows())[0].body)).toBe(true);expect(provider.send).not.toHaveBeenCalled();
    await Promise.all([runCrmReplyBatch(callback),runCrmReplyBatch(callback)]);
    expect(provider.send).toHaveBeenCalledOnce();expect((await rows())[0]).toMatchObject({status:'accepted'});
    await enqueueCrmReply(f.merchantId,data);await runCrmReplyBatch(callback);expect(provider.send).toHaveBeenCalledOnce();
    expect(await q("SELECT id FROM messages WHERE conversationId=? AND direction='outgoing'",[conversation])).toHaveLength(1);
    await collectCrmConversation(f.merchantId,conversation);
    expect(await q('SELECT id FROM byaan_crm_outbox WHERE merchant_id=?',[f.merchantId])).not.toHaveLength(0);
  });
  it.each(['text','binding','conversation','actor','extra'])('rejects changed %s and never accepts an arbitrary recipient',async field=>{
    const data=input();await enqueueCrmReply(f.merchantId,data);
    const changed=field==='text'?{...data,text:'Changed',body_digest:hash('Changed')}:field==='binding'?{...data,binding_version:randomUUID()}
      :field==='conversation'?{...data,conversation_id:'conv_999999999'}:field==='actor'?{...data,actor_key:'b'.repeat(64)}:{...data,to:'966599999999'};
    await expect(enqueueCrmReply(f.merchantId,changed)).rejects.toThrow();expect(provider.send).not.toHaveBeenCalled();
  });
  it.each(['owner','phone','optout','expiry','account'])('blocks a changed %s before provider transport',async change=>{
    await enqueueCrmReply(f.merchantId,input());
    if(change==='owner')await q('UPDATE conversations SET human_takeover=0,handoff_version=handoff_version+1 WHERE id=?',[conversation]);
    if(change==='phone')await q("UPDATE conversations SET customerPhone='966599999999' WHERE id=?",[conversation]);
    if(change==='optout')await q("INSERT INTO campaign_optouts (merchant_id,customer_phone,reason) VALUES (?,'966500000071','test')",[f.merchantId]);
    if(change==='expiry')await q('UPDATE byaan_crm_replies SET valid_until=TIMESTAMPADD(MINUTE,-1,UTC_TIMESTAMP()) WHERE merchant_id=?',[f.merchantId]);
    if(change==='account')await q("UPDATE whatsapp_instances SET token='changed' WHERE id=?",[instance]);
    await runCrmReplyBatch(callback);expect(provider.send).not.toHaveBeenCalled();
  });
  it('rejects denied CRM authority and never bypasses the channel guard',async()=>{
    await enqueueCrmReply(f.merchantId,input());
    await runCrmReplyBatch(async()=>({status:200,data:{allowed:false}}));
    expect((await rows())[0].status).toBe('rejected');expect(provider.send).not.toHaveBeenCalled();
    const r=(await rows())[0];await sendMerchantWhatsApp({merchantId:f.merchantId,instanceRecordId:instance,idempotencyKey:`crm_reply:${f.merchantId}:${r.id}`,kind:'text',to:'966500000071',text:'forged'});
    expect(provider.send).not.toHaveBeenCalled();
  });
  it('retains an unknown result without a second provider call',async()=>{
    const data=input();await enqueueCrmReply(f.merchantId,data);provider.send.mockRejectedValue(Error('transport lost'));
    await runCrmReplyBatch(callback);expect((await rows())[0].status).toBe('unknown');
    await q('UPDATE byaan_crm_replies SET claimed_at=TIMESTAMPADD(MINUTE,-5,UTC_TIMESTAMP()) WHERE merchant_id=?',[f.merchantId]);
    await enqueueCrmReply(f.merchantId,data);await runCrmReplyBatch(callback);expect(provider.send).toHaveBeenCalledOnce();
    expect(await q("SELECT id FROM messages WHERE conversationId=? AND direction='outgoing'",[conversation])).toHaveLength(0);
  });
  it('redacts redundant aged bodies while retaining accepted replay protection',async()=>{
    const data=input();await enqueueCrmReply(f.merchantId,data);await runCrmReplyBatch(callback);
    await q("UPDATE byaan_crm_replies SET created_at='2020-01-01' WHERE merchant_id=?",[f.merchantId]);
    expect(await pruneCrmReplyBodies()).toBeGreaterThan(0);expect((await rows())[0]).toMatchObject({body:null,status:'accepted'});
    expect(await enqueueCrmReply(f.merchantId,data)).toMatchObject({status:'accepted'});expect(provider.send).toHaveBeenCalledOnce();
    expect((await q("SELECT request_json FROM whatsapp_message_deliveries WHERE merchant_id=? AND idempotency_key LIKE 'crm_reply:%'",[f.merchantId]))[0].request_json).toBeNull();
  });
});
