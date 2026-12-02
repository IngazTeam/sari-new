import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {PoolConnection} from 'mysql2/promise';
import {getPool} from '../db/connection';
import {assertRuntimeSchema} from '../db/schema-readiness';
import {encryptSecret,decryptSecret,isEncryptedSecret} from '../security/secrets';
import {staffAccountDigest,staffPhoneKey} from '../ai/sales-staff-acceptance-contract';
import {sendMerchantWhatsApp} from '../channels/whatsapp/service';
import type {SendMerchantWhatsAppInput,WhatsAppProviderConfig} from '../channels/whatsapp/types';
import {withCrmBridge,checkCrmReplyAuthority,type CrmBridgeTransport} from './byaan-crm-bridge';

const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const digest=z.string().regex(/^[a-f0-9]{64}$/);
export const crmReplyInput=z.object({request_id:z.string().uuid(),binding_version:z.string().uuid(),
  conversation_id:z.string().regex(/^conv_[1-9][0-9]{0,9}$/),actor_key:digest,
  ownership_version:z.number().int().positive(),message_id:z.number().int().positive(),
  text:z.string().trim().min(1).max(4096).refine(v=>!/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)),
  body_digest:digest,reviewed:z.literal(true),
}).strict().refine(v=>hash(v.text)===v.body_digest);
const key=(r:any)=>`crm_reply:${r.merchant_id}:${r.id}`;
const json=(v:any)=>typeof v==='string'?JSON.parse(v):v;
const deny=():never=>{throw Error('crm_reply_unavailable');};
export async function crmReplyReady(){
  await assertRuntimeSchema('Byaan CRM replies',[{table:'byaan_crm_replies',columns:['body_digest','account_digest','settled_at'],
    uniqueIndexes:[{name:'crm_reply_request',columns:['merchant_id','request_id']}]}],{cacheSuccess:false});
}
const config=(a:any):WhatsAppProviderConfig=>({provider:a.provider||'green_api',instanceId:String(a.instance_id),token:decryptSecret(a.token),
  apiUrl:a.api_url,phoneNumberId:a.phone_number_id,providerAccountId:a.provider_account_id});
async function current(db:PoolConnection,merchant:number,conversation:number,version:number,anchor:number){
  const [rows]=await db.execute<any[]>('SELECT * FROM conversations WHERE merchantId=? AND id=? FOR UPDATE',[merchant,conversation]);
  const c=rows[0];
  if(!c||c.human_takeover!==1||c.handoff_version+1!==version||!/^\+?[0-9]{8,15}$/.test(c.customerPhone))return deny();
  const [last]=await db.execute<any[]>('SELECT MAX(id) AS id FROM messages WHERE conversationId=?',[conversation]);
  if(Number(last[0].id)!==anchor)return deny();
  const [accounts]=await db.execute<any[]>("SELECT * FROM whatsapp_instances WHERE merchant_id=? AND is_primary=1 AND status='active' FOR SHARE",[merchant]);
  if(accounts.length!==1)return deny();
  const a=accounts[0],provider=config(a);
  if(provider.provider==='mock'&&process.env.NODE_ENV!=='test')return deny();
  const [messages]=await db.execute<any[]>(`SELECT m.id FROM messages m JOIN byaan_crm_message_sources s ON s.message_id=m.id
    LEFT JOIN customer_profiles p ON p.merchant_id=s.merchant_id AND p.customer_phone=?
    WHERE m.conversationId=? AND s.merchant_id=? AND m.direction='incoming' AND m.sender_type='customer'
    AND m.id>COALESCE(p.memory_forget_before_message_id,0)
    AND (? <> 'meta_cloud' OR m.createdAt>TIMESTAMPADD(HOUR,-24,UTC_TIMESTAMP()))
    ORDER BY m.id DESC LIMIT 1`,[c.customerPhone,conversation,merchant,provider.provider]);
  if(!messages.length)return deny();
  const [stop]=await db.execute<any[]>('SELECT id FROM campaign_optouts WHERE merchant_id=? AND customer_phone=? LIMIT 1',[merchant,c.customerPhone.replace(/\D/g,'')]);
  if(stop.length)return deny();
  return {phone:c.customerPhone,account:a,config:provider};
}
/** Durable queue only. The platform identity remains distinct from a Sari staff account. */
export async function enqueueCrmReply(merchant:number,raw:unknown){
  const input=crmReplyInput.parse(raw);await crmReplyReady();const requestHash=hash(JSON.stringify(input));
  return withCrmBridge(merchant,input.binding_version,async db=>{
    const [old]=await db.execute<any[]>('SELECT * FROM byaan_crm_replies WHERE merchant_id=? AND request_id=? FOR UPDATE',[merchant,input.request_id]);
    if(old.length){if(old[0].request_hash!==requestHash)return deny();return receipt(old[0]);}
    const conversation=Number(input.conversation_id.slice(5));
    const live=await current(db,merchant,conversation,input.ownership_version,input.message_id);
    const sealed=encryptSecret(input.text);if(!isEncryptedSecret(sealed))return deny();
    await db.execute(`INSERT INTO byaan_crm_replies (merchant_id,conversation_id,request_id,binding_version,request_hash,actor_key,
      ownership_version,anchor_message_id,instance_id,account_digest,customer_key,body,body_digest,valid_until)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,TIMESTAMPADD(MINUTE,10,UTC_TIMESTAMP(3)))`,[merchant,conversation,input.request_id,input.binding_version,requestHash,input.actor_key,
        input.ownership_version,input.message_id,live.account.id,staffAccountDigest(live.config),staffPhoneKey(merchant,live.phone),sealed,input.body_digest]);
    return {queued:true,request_id:input.request_id,binding_version:input.binding_version,body_digest:input.body_digest,status:'queued'};
  });
}
const receipt=(r:any)=>({queued:true,request_id:r.request_id,binding_version:r.binding_version,body_digest:r.body_digest,status:r.status});
function callback(r:any,outcome?:string){return {request_id:r.request_id,binding_version:r.binding_version,merchant_id:String(r.merchant_id),
  conversation_id:`conv_${r.conversation_id}`,actor_key:r.actor_key,ownership_version:r.ownership_version,message_id:r.anchor_message_id,
  body_digest:r.body_digest,...(outcome?{outcome}:{})};}

/** Called around provider transport under the same merchant/conversation locks as ownership changes. */
export async function withCrmReplyAuthority<T>(input:SendMerchantWhatsAppInput,provider:WhatsAppProviderConfig,work:(db:PoolConnection)=>Promise<T>):Promise<T>{
  if(Object.keys(input).some(k=>!['merchantId','instanceRecordId','idempotencyKey','kind','to','text','crmReplyGuard'].includes(k)))return deny();
  const guard=z.object({id:z.number().int().positive(),digest}).strict().parse(input.crmReplyGuard);
  const pool=await getPool();if(!pool)return deny();
  const [entries]=await pool.execute<any[]>('SELECT binding_version FROM byaan_crm_replies WHERE merchant_id=? AND id=?',[input.merchantId,guard.id]);
  if(!entries.length)return deny();
  return withCrmBridge(input.merchantId,entries[0].binding_version,async db=>{
    const [rows]=await db.execute<any[]>('SELECT *,valid_until>UTC_TIMESTAMP(3) AS fresh FROM byaan_crm_replies WHERE merchant_id=? AND id=? FOR UPDATE',[input.merchantId,guard.id]);
    const r=rows[0];if(!r||r.status!=='dispatching'||!r.fresh||guard.digest!==r.body_digest||input.kind!=='text'||input.idempotencyKey!==key(r)
      ||input.instanceRecordId!==r.instance_id||hash(input.text||'')!==r.body_digest||staffPhoneKey(input.merchantId,input.to)!==r.customer_key
      ||input.retryFailed||input.mediaUrl||input.template)return deny();
    const live=await current(db,r.merchant_id,r.conversation_id,r.ownership_version,r.anchor_message_id);
    if(live.account.id!==r.instance_id||staffAccountDigest(live.config)!==r.account_digest||staffAccountDigest(provider)!==r.account_digest)return deny();
    return work(db);
  });
}

async function reconcile(r:any){
  return withCrmBridge(r.merchant_id,r.binding_version,async db=>{
    const [rows]=await db.execute<any[]>('SELECT * FROM byaan_crm_replies WHERE id=? AND merchant_id=? FOR UPDATE',[r.id,r.merchant_id]);
    r=rows[0];if(!r)return deny();
    const [deliveries]=await db.execute<any[]>('SELECT * FROM whatsapp_message_deliveries WHERE merchant_id=? AND idempotency_key=? FOR UPDATE',[r.merchant_id,key(r)]);
    const d=deliveries[0];
    if(!d){if(['dispatching','unknown'].includes(r.status))await db.execute("UPDATE byaan_crm_replies SET status='unknown' WHERE id=?",[r.id]);return;}
    const request=json(d.request_json);
    if(d.instance_id!==r.instance_id||request?.crmReplyGuard?.id!==r.id||request?.crmReplyGuard?.digest!==r.body_digest
      ||request.kind!=='text'||hash(request.text||'')!==r.body_digest||staffPhoneKey(r.merchant_id,request.to)!==r.customer_key)return deny();
    const accepted=['sent','delivered','read'].includes(d.status)&&d.provider_message_id&&!d.error_code;
    const status=accepted?'accepted':d.status==='failed'?'rejected':'unknown';
    let message=r.projected_message_id;
    const [currentCustomer]=await db.execute<any[]>('SELECT customerPhone FROM conversations WHERE merchantId=? AND id=?',[r.merchant_id,r.conversation_id]);
    if(accepted&&!message&&r.body&&currentCustomer.length&&staffPhoneKey(r.merchant_id,currentCustomer[0].customerPhone)===r.customer_key){
      const [profiles]=await db.execute<any[]>('SELECT memory_forget_before_message_id AS cutoff FROM customer_profiles WHERE merchant_id=? AND customer_phone=?',[r.merchant_id,request.to]);
      if(Number(profiles[0]?.cutoff||0)<r.anchor_message_id){
        const external=`crm-reply:${r.request_id}`;
        const [existing]=await db.execute<any[]>('SELECT id,content FROM messages WHERE conversationId=? AND externalId=?',[r.conversation_id,external]);
        const text=decryptSecret(r.body);if(hash(text)!==r.body_digest)return deny();
        if(existing.length){if(existing[0].content!==text)return deny();message=existing[0].id;}
        else {const [saved]=await db.execute<any>(`INSERT INTO messages (conversationId,direction,messageType,content,externalId,isProcessed,sender_type,createdAt)
          VALUES (?,'outgoing','text',?,?,1,'merchant',UTC_TIMESTAMP())`,[r.conversation_id,text,external]);message=saved.insertId;}
        await db.execute("INSERT IGNORE INTO byaan_crm_message_sources (message_id,merchant_id,conversation_id,purpose) VALUES (?,?,?,'sales')",[message,r.merchant_id,r.conversation_id]);
        await db.execute('UPDATE conversations SET lastMessageAt=UTC_TIMESTAMP() WHERE merchantId=? AND id=?',[r.merchant_id,r.conversation_id]);
      }
    }
    await db.execute('UPDATE byaan_crm_replies SET status=?,projected_message_id=? WHERE id=?',[status,message||null,r.id]);
  });
}

/** Never resend an unknown provider attempt. Recovery only reads the durable channel receipt. */
export async function runCrmReplyBatch(deliver?:CrmBridgeTransport){
  await crmReplyReady();const pool=await getPool();if(!pool)return;
  await pruneCrmReplyBodies();
  const [rows]=await pool.execute<any[]>(`SELECT * FROM byaan_crm_replies WHERE settled_at IS NULL
    AND (status='queued' OR (status IN ('dispatching','unknown','accepted','rejected') AND claimed_at<TIMESTAMPADD(MINUTE,-2,UTC_TIMESTAMP(3))))
    ORDER BY COALESCE(claimed_at,created_at),id LIMIT 25`);
  for(const r of rows){try{
    if(r.status==='queued'){
      const [claim]=await pool.execute<any>("UPDATE byaan_crm_replies SET status='dispatching',claimed_at=UTC_TIMESTAMP(3) WHERE id=? AND status='queued'",[r.id]);
      if(claim.affectedRows!==1)continue;
      const data=callback(r);let allowed=false;
      try{const response=await checkCrmReplyAuthority(r.merchant_id,r.binding_version,data,deliver);
        allowed=response.status===200&&response.data?.allowed===true&&Object.entries(data).every(([k,v])=>response.data[k]===v);
      }catch{/* Fail closed before the provider. */}
      if(!allowed){await pool.execute("UPDATE byaan_crm_replies SET status='rejected' WHERE id=? AND status='dispatching'",[r.id]);}
      else{
        let prepared:{phone:string;text:string}|null=null;
        try{
          const live=await withCrmBridge(r.merchant_id,r.binding_version,db=>current(db,r.merchant_id,r.conversation_id,r.ownership_version,r.anchor_message_id));
          const text=decryptSecret(r.body);if(hash(text)!==r.body_digest)deny();prepared={phone:live.phone,text};
        }catch{await pool.execute("UPDATE byaan_crm_replies SET status='rejected' WHERE id=? AND status='dispatching'",[r.id]);}
        if(prepared)await sendMerchantWhatsApp({merchantId:r.merchant_id,instanceRecordId:r.instance_id,idempotencyKey:key(r),kind:'text',to:prepared.phone,text:prepared.text,
          crmReplyGuard:{id:Number(r.id),digest:r.body_digest}}).catch(()=>{});
        await reconcile(r);
      }
    }else {
      await pool.execute('UPDATE byaan_crm_replies SET claimed_at=UTC_TIMESTAMP(3) WHERE id=?',[r.id]);
      if(['dispatching','unknown'].includes(r.status))await reconcile(r);
    }
    const [fresh]=await pool.execute<any[]>('SELECT * FROM byaan_crm_replies WHERE id=?',[r.id]);
    const state=fresh[0];if(!state||!['accepted','rejected','unknown'].includes(state.status))continue;
    const response=await checkCrmReplyAuthority(r.merchant_id,r.binding_version,callback(state,state.status),deliver);
    if(response.status===200&&response.data?.applied===true&&response.data.request_id===r.request_id&&state.status!=='unknown')
      await pool.execute('UPDATE byaan_crm_replies SET settled_at=UTC_TIMESTAMP(3) WHERE id=?',[r.id]);
  }catch{/* Persisted attempts remain visible; no blind re-send. */}}
}

/** Keep replay receipts, but not a second permanent copy of customer-facing text. */
export async function pruneCrmReplyBodies(){
  await crmReplyReady();const pool=await getPool();if(!pool)return 0;
  const [rows]=await pool.execute<any[]>("SELECT id,merchant_id FROM byaan_crm_replies WHERE body IS NOT NULL AND created_at<TIMESTAMPADD(DAY,-30,UTC_TIMESTAMP()) ORDER BY id LIMIT 50");
  for(const r of rows){
    await pool.execute('UPDATE byaan_crm_replies SET body=NULL WHERE id=? AND merchant_id=?',[r.id,r.merchant_id]);
    await pool.execute('UPDATE whatsapp_message_deliveries SET request_json=NULL WHERE merchant_id=? AND idempotency_key=?',[r.merchant_id,key(r)]);
  }
  return rows.length;
}
