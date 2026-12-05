import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ model: vi.fn(), settings: vi.fn() }));
vi.mock('./openai', () => ({ callGPT4: mocks.model }));
vi.mock('../db_ai_settings', () => ({ getTextGenerationSettings: mocks.settings }));
import { getPool, closeDb } from '../db/connection';
import { assertDisposableDatabase, createDisposableMerchant, cleanupDisposableMerchants } from '../tests/helpers/disposable-merchant';
import { understandConversation, readStoredUnderstanding, withStoredUnderstanding } from './conversation-understanding';
import { withConversationUnderstanding, currentConversationUnderstanding, semanticAction } from './conversation-understanding-context';
import type { CheckoutIdentity } from './checkout-agreements';
import { captureContextualCustomerMemory } from './customer-memory';
import {memoryUnderstandingFixture} from '../tests/helpers/memory-understanding-fixture';
import { resolveContextualAgent } from './contextual-agent-routing';
import { createHash } from 'node:crypto';
import { budgetAlternativeReply } from './price-negotiation';
import { leadQualificationHistory, reviewLeadOpportunity } from './lead-qualification-history';
import { updateSalesSectorSettings } from './sales-sector-settings';
import { readReplyCatalog, searchRelevantProducts } from './sari-personality';

describe.skipIf(!process.env.DATABASE_URL)('durable semantic interpretation and hostile context changes', () => {
  const q = async (sql: string, args: unknown[] = []): Promise<any> => (await (await getPool())!.execute(sql, args))[0];
  let input: CheckoutIdentity & { message: string }, users: number[];
  const incoming = async (message: string) => ({ ...input, message, incomingMessageId: Number((await q("INSERT INTO messages(conversationId,direction,messageType,content) VALUES (?,'incoming','text',?)", [input.conversationId, message])).insertId) });
  const addAgent = async (name: string, role: string, merchantId = input.merchantId) => Number((await q(
    "INSERT INTO virtual_agents(merchant_id,name,role,personality_prompt,trigger_keywords) VALUES (?,?,?,?,?)",
    [merchantId, name, role, `خبرة في ${role}`, '["نعم"]'])).insertId);
  function requestContext(messages: any[]) {
    const parts = messages.filter(m => m.role === 'user').map(m => JSON.parse(m.content));
    return parts.length === 1 ? parts[0] : JSON.parse(parts.slice(0, -1).map(p => p.data).join(''));
  }
  function output(messages: any[]) {
    const message = requestContext(messages).messages.at(-1);
    return JSON.stringify({ version: 1, intent: 'inquiring', goal: 'explain_requested_information', action: 'respond', confidence: 0.97, conditional: false, ambiguous: false, targetQuoteId: null, targetProvider: 'none', productIds: [], sessionIndex: null, requestKind: 'ordinary', sentiment: 'neutral', topicChanged: false, objection: 'none', needs: ['جدول مناسب'], unresolvedQuestions: [], summary: 'موافقة على الشرح المطلوب سابقًا.', nextStep: 'answer', evidence: [{ messageId: message.id, excerpt: message.content }] });
  }
  beforeEach(async () => {
    assertDisposableDatabase(); vi.clearAllMocks(); users = [];
    const owner = await createDisposableMerchant('semantic-context'); users.push(owner.userId);
    const conv = await q("INSERT INTO conversations(merchantId,customerPhone,status) VALUES (?,'966501234567','active')", [owner.merchantId]);
    input = { merchantId: owner.merchantId, conversationId: conv.insertId, incomingMessageId: 0, customerPhone: '966501234567', message: '' };
    await incoming('أحتاج موعدًا صباحيًا لأن عملي في المساء');
    await q("INSERT INTO messages(conversationId,direction,messageType,content) VALUES (?,'outgoing','text','تحب أوضح الفرق بين الخيارات؟')", [input.conversationId]);
    input = await incoming('نعم'); mocks.settings.mockResolvedValue({ model: 'central-admin-model', textGenerationProvider: 'openai', isActive: true });
    mocks.model.mockImplementation(async messages => output(messages));
  });
  afterEach(async () => { await cleanupDisposableMerchants(users); }); afterAll(closeDb);
  it('persists grounded both-speaker analysis once and uses the superadmin model and shared provider entry point', async () => {
    const context = await understandConversation(input); expect(context?.analysis.action).toBe('respond');
    expect(context?.model).toBe('central-admin-model');
    expect(mocks.model).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ model: 'central-admin-model', merchantId: input.merchantId, conversationId: input.conversationId, taskType: 'sari.customer.intent', noRetry: true }));
    expect(JSON.parse(mocks.model.mock.calls[0][0][1].content).messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((await understandConversation(input))?.analysis).toEqual(context?.analysis); expect(mocks.model).toHaveBeenCalledOnce();
    await withStoredUnderstanding((await getPool())!, input, async () => expect(semanticAction('نعم', ['confirm_offer'])).toBe(false));
  });
  it('returns a scored turn to the owner with its evidence and drops it after a memory reset',async()=>{
    const profileId=Number((await q('INSERT INTO customer_profiles(merchant_id,customer_phone) VALUES(?,?)',[input.merchantId,input.customerPhone])).insertId);
    const analysis=(await understandConversation(input))!.analysis;
    const report=await leadQualificationHistory(input.merchantId,profileId);
    expect(report.history).toHaveLength(1);
    expect(report.history[0]).toMatchObject({score:analysis.qualification,conversationId:input.conversationId});
    await expect(leadQualificationHistory(input.merchantId+1,profileId)).rejects.toThrow();
    const {reviewLeadOpportunity}=await import('./lead-qualification-history');
    const correction={profileId,conversationId:input.conversationId,sourceMessageId:input.incomingMessageId,opportunityName:'توريد المطعم',readiness:50 as const,expectedRevision:0};
    await expect(reviewLeadOpportunity(input.merchantId+1,users[0],correction)).rejects.toThrow();
    await reviewLeadOpportunity(input.merchantId,users[0],correction);
    await expect(reviewLeadOpportunity(input.merchantId,users[0],correction)).rejects.toThrow();
    expect((await leadQualificationHistory(input.merchantId,profileId)).history[0]).toMatchObject({score:analysis.qualification, review:{name:'توريد المطعم',readiness:50,revision:1}});
    await q('UPDATE customer_profiles SET memory_forget_before_message_id=? WHERE id=?',[input.incomingMessageId,profileId]);
    await expect(reviewLeadOpportunity(input.merchantId,users[0],{...correction,expectedRevision:1})).rejects.toThrow();
    expect((await leadQualificationHistory(input.merchantId,profileId)).history).toEqual([]);
  });
  it('preserves a dated merchant fit review and stops carrying expired needs into a new opportunity', async()=>{
    const profileId=Number((await q('INSERT INTO customer_profiles(merchant_id,customer_phone) VALUES(?,?)',[input.merchantId,input.customerPhone])).insertId);
    const productId=Number((await q("INSERT INTO products(merchantId,name,price,price_unit,currency,stock) VALUES(?,'ترخيص مقطوعة',25000,'minor','SAR',5)",[input.merchantId])).insertId);
    await updateSalesSectorSettings({merchantId:input.merchantId,actorUserId:users[0],playbookId:'general',expectedRevision:0,
      detail:{activity:'موسيقى',question:'ما الاستخدام؟',qualificationPolicy:{days:2,required:['rights','timing']}}});
    await q('UPDATE messages SET createdAt=DATE_SUB(CURRENT_TIMESTAMP,INTERVAL 10 DAY) WHERE conversationId=?',[input.conversationId]);
    mocks.model.mockImplementationOnce(async messages=>JSON.stringify({...JSON.parse(output(messages)),productIds:[productId]}));
    const first=(await understandConversation(input))!.analysis;
    const score=first.qualification!;
    expect(score.productFit).toMatchObject([{productId,criteria:[{kind:'rights',status:'unknown'},{kind:'timing',status:'unknown'}]}]);
    const edit={profileId,conversationId:input.conversationId,sourceMessageId:input.incomingMessageId,opportunityName:'ترخيص إذاعي',
      readiness:50 as const,expectedRevision:0};
    const rights={productId,kind:'rights' as const,status:'met' as const,note:'ترخيص البث مؤكد بالعقد'};
    for (const wrong of [{...rights,productId:productId+1},{...rights,kind:'destination' as const}]) {
      await expect(reviewLeadOpportunity(input.merchantId,users[0],{...edit,fitReview:[wrong]})).rejects.toThrow('outside');
    }
    await reviewLeadOpportunity(input.merchantId,users[0],{...edit,fitReview:[rights]});
    await expect(reviewLeadOpportunity(input.merchantId,users[0],edit)).rejects.toThrow('changed');
    await reviewLeadOpportunity(input.merchantId,users[0],{...edit,expectedRevision:1});
    const entry=(await leadQualificationHistory(input.merchantId,profileId)).history[0];
    expect(entry.review?.fitReview).toEqual([rights]);
    expect(entry.score).toEqual(score);
    expect(Date.parse(entry.expiresAt)).toBe(Date.parse(entry.recordedAt)+2*86400000);
    expect(Date.parse(entry.expiresAt)).toBeLessThan(Date.now());
    const next=await incoming('استفسار جديد عن منتج مختلف');
    expect(await understandConversation(next)).not.toBeNull();
    expect(requestContext(mocks.model.mock.calls.at(-1)![0])).not.toHaveProperty('previousUnderstanding');
    await reviewLeadOpportunity(input.merchantId,users[0],{...edit,expectedRevision:2,fitReview:[]});
    expect((await leadQualificationHistory(input.merchantId,profileId)).history.find(h=>h.score.sourceMessageId===input.incomingMessageId)?.review?.fitReview).toEqual([]);
  });
  it('reserves concurrent interpretation once without holding SQL while waiting for AI', async () => {
    let release!: () => void, started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const releasePromise = new Promise<void>(resolve => { release = resolve; });
    mocks.model.mockImplementation(async messages => { started(); await releasePromise; return output(messages); });
    const first = understandConversation(input); await startedPromise;
    try { expect(await understandConversation(input)).toBeNull(); } finally { release(); }
    expect(await first).not.toBeNull(); expect(mocks.model).toHaveBeenCalledOnce();
  });
  it('respects central disablement even when this message already has a ready interpretation', async () => {
    expect(await understandConversation(input)).not.toBeNull();
    mocks.settings.mockResolvedValue({ model: 'central-admin-model', isActive: false });
    expect(await understandConversation(input)).toBeNull(); expect(mocks.model).toHaveBeenCalledOnce();
    expect(await understandConversation(await incoming('هل أقدر أكمل؟'))).toBeNull(); expect(mocks.model).toHaveBeenCalledOnce();
  });
  it.each(['provider outage', 'malformed', 'fabricated evidence', 'foreign product'])('fails closed on %s and never retries through keyword action', async attack => {
    mocks.model.mockImplementation(async messages => {
      if (attack === 'provider outage') throw Error('synthetic outage');
      if (attack === 'malformed') return 'yes';
      const result = JSON.parse(output(messages));
      if (attack === 'fabricated evidence') result.evidence[0].excerpt = 'اتفقنا على الدفع'; else result.productIds = [2147483000];
      return JSON.stringify(result);
    });
    expect(await understandConversation(input)).toBeNull(); expect(await understandConversation(input)).toBeNull(); expect(mocks.model).toHaveBeenCalledOnce();
    await withStoredUnderstanding((await getPool())!, input, async () => expect(semanticAction('نعم', ['confirm_offer'])).toBe(false));
  });
  it.each(['handoff', 'new message', 'memory deletion', 'source changed', 'history changed'])('discards output after %s during provider I/O', async attack => {
    mocks.model.mockImplementation(async messages => {
      if (attack === 'handoff') await q('UPDATE conversations SET human_takeover=1,handoff_version=handoff_version+1 WHERE id=?', [input.conversationId]);
      if (attack === 'new message') await incoming('انتظر، غيرت رأيي');
      if (attack === 'memory deletion') await q('INSERT INTO customer_profiles(merchant_id,customer_phone,memory_forget_before_message_id) VALUES (?,?,?)', [input.merchantId, input.customerPhone, input.incomingMessageId - 1]);
      if (attack === 'source changed') await q("UPDATE messages SET content='لا' WHERE id=?", [input.incomingMessageId]);
      if (attack === 'history changed') await q("UPDATE messages SET content='هل تؤكد الطلب؟' WHERE conversationId=? AND direction='outgoing'", [input.conversationId]);
      return output(messages);
    });
    expect(await understandConversation(input)).toBeNull();
    expect((await q('SELECT state,result_json FROM ai_conversation_understanding WHERE merchant_id=?', [input.merchantId]))[0]).toMatchObject({ state: 'failed', result_json: null });
  });
  it.each(['result', 'source', 'history', 'handoff', 'memory'])('rejects persisted %s tampering at final read', async attack => {
    await understandConversation(input);
    if (attack === 'result') await q("UPDATE ai_conversation_understanding SET result_json=JSON_SET(result_json,'$.action','confirm_offer') WHERE merchant_id=?", [input.merchantId]);
    if (attack === 'source') await q("UPDATE messages SET content='غير موافق' WHERE id=?", [input.incomingMessageId]);
    if (attack === 'history') await q("DELETE FROM messages WHERE conversationId=? AND direction='outgoing'", [input.conversationId]);
    if (attack === 'handoff') await q('UPDATE conversations SET handoff_version=handoff_version+1 WHERE id=?', [input.conversationId]);
    if (attack === 'memory') await q('INSERT INTO customer_profiles(merchant_id,customer_phone,memory_forget_before_message_id) VALUES (?,?,?)', [input.merchantId, input.customerPhone, input.incomingMessageId - 1]);
    await expect(readStoredUnderstanding((await getPool())!, input)).rejects.toThrow();
  });
  it('rejects cross-tenant, forged phone/text and superseded inputs before AI', async () => {
    const other = await createDisposableMerchant('semantic-other'); users.push(other.userId);
    for (const change of [{ merchantId: other.merchantId }, { customerPhone: '966500000999' }, { message: 'اشتريت' }]) await expect(understandConversation({ ...input, ...change })).rejects.toThrow();
    expect(mocks.model).not.toHaveBeenCalled();
  });
  it('historical lookup uses the message ID even when two messages both say yes', async () => {
    const previous = await understandConversation(input); const next = await incoming('نعم');
    const current = { ...previous!, incomingMessageId: next.incomingMessageId, analysis: { ...previous!.analysis, action: 'confirm_offer' as const, targetQuoteId: 99, targetProvider: 'local' as const } };
    await withConversationUnderstanding(current, async () => {
      await withStoredUnderstanding((await getPool())!, input, async () => expect(currentConversationUnderstanding()?.action).toBe('respond'), true);
      expect(currentConversationUnderstanding()?.action).toBe('confirm_offer');
    });
  });
  it('carries verified customer memory and a rolling interpretation into the next conversation turn', async () => {
    const budget = await incoming('ميزانيتي 500 ريال');
    mocks.model.mockImplementationOnce(async messages=>JSON.stringify(memoryUnderstandingFixture(JSON.parse(messages[1].content),[{field:'budget',value:{amountMinor:50000,currency:'SAR'}}])));
    await understandConversation(budget); await captureContextualCustomerMemory(budget);
    const previous = await understandConversation(budget); expect(previous).not.toBeNull();
    const next = await incoming('وش تقترح يناسبني؟');
    expect(await understandConversation(next)).not.toBeNull();
    const context = JSON.parse(mocks.model.mock.calls.at(-1)![0][1].content);
    expect(context.previousUnderstanding.summary).toBe(previous!.analysis.summary);
    expect(context.memory).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'budget', sourceMessageId: budget.incomingMessageId })]));
    expect(context).not.toHaveProperty('customerPhone');
  });
  it('replays a delivered offer, then finds an affordable alternative outside the first 200 products', async () => {
    const merchantId = input.merchantId;
    const addProduct = async (name: string, price: number) => Number((await q(
      "INSERT INTO products (merchantId,name,price,price_unit,currency,stock,category) VALUES (?, ?, ?, 'minor','SAR',4,'عطور')",
      [merchantId, name, price])).insertId);
    const original = await addProduct('عطر العنبر المركز', 45000);
    const fillers = Array.from({ length: 205 }, (_, i) => [merchantId, `عطر العنبر ${i}`, 60000, 'minor', 1, 'عطور']);
    await (await getPool())!.query("INSERT INTO products (merchantId,name,price,price_unit,stock,category) VALUES ?", [fillers]);
    const alternative = await addProduct('عطر العنبر اليومي', 27500);
    const said = async (text: string) => Number((await q(
      "INSERT INTO messages(conversationId,direction,messageType,sender_type,isProcessed,content,aiResponse) VALUES (?,'outgoing','text','assistant',1,?,?)",
      [input.conversationId, text, text])).insertId);
    const offerMessageId = await said('أرشّح لك عطر العنبر المركز بسعر ٤٥٠ ريال.');
    const objection = await incoming('غالي');
    mocks.model.mockImplementationOnce(async messages => JSON.stringify({ ...JSON.parse(output(messages)),
      intent: 'objecting', goal: 'understand_objection', objection: 'price', productIds: [original] }));
    expect((await understandConversation(objection))?.analysis.priceObjectionRound).toBe(1);
    await said('وش الحد المناسب لك؟');
    const ceiling = await incoming('آخري ٣٠٠');
    mocks.model.mockImplementationOnce(async messages => {
      const context = requestContext(messages);
      expect(context.previousPriceTurn).toEqual({ messageId: objection.incomingMessageId, round: 1 });
      expect(context.catalog.some((p: any) => p.id === alternative)).toBe(true);
      return JSON.stringify({ ...JSON.parse(output(messages)), intent: 'objecting', goal: 'understand_objection',
        objection: 'price', productIds: [original], budgetAlternative: { offerMessageId, offeredProductId: original,
          amountText: '٣٠٠', currency: 'SAR', alternativeProductId: alternative } });
    });
    const resolved = await understandConversation(ceiling);
    expect(resolved?.analysis.priceObjectionRound).toBe(2);
    const replay = await understandConversation(ceiling);
    expect(replay?.analysis).toEqual(resolved?.analysis);
    expect(mocks.model).toHaveBeenCalledTimes(2);
    await withConversationUnderstanding(replay!, async () => {
      const render = async () => budgetAlternativeReply(replay!.analysis,
        await searchRelevantProducts(ceiling.message, await readReplyCatalog(merchantId)), ceiling.message);
      expect(await render()).toMatch(/عطر العنبر اليومي.*بدل عطر العنبر المركز/);
      await q('UPDATE products SET stock=0 WHERE id=? AND merchantId=?', [alternative, merchantId]);
      expect(await render()).not.toContain('عطر العنبر اليومي');
    });
  });
  it('interprets only available tenant specializations and persists the contextual choice instead of a matching keyword', async () => {
    const first = await addAgent('المحاسب', 'المحاسبة'), chosen = await addAgent('نورة', 'تدريب');
    const inactive = await addAgent('معطل', 'مبيعات'), offShift = await addAgent('خارج الدوام', 'مبيعات');
    await q('UPDATE virtual_agents SET is_active=0 WHERE id=?', [inactive]);
    await q("UPDATE virtual_agents SET shift_start='00:00',shift_end='00:00' WHERE id=?", [offShift]);
    await q('UPDATE conversations SET current_agent_id=? WHERE id=?', [first, input.conversationId]);
    const other = await createDisposableMerchant('semantic-agents-other'); users.push(other.userId);
    await addAgent('موظف تيننت آخر', 'تدريب', other.merchantId);
    input = await incoming('لا أريد المحاسب، أريد مقارنة الدورتين');
    mocks.model.mockImplementation(async messages => {
      const request = JSON.parse(messages[1].content);
      expect(request.agents.map((a: any) => a.id)).toEqual([first, chosen]);
      expect(request.currentAgentId).toBe(first);
      expect(request.agents[1]).toMatchObject({ name: 'نورة', role: 'تدريب', expertise: expect.stringContaining('خبرة في تدريب') });
      expect(request.agents[0]).not.toHaveProperty('triggerKeywords');
      return JSON.stringify({ ...JSON.parse(output(messages)), virtualAgentId: chosen });
    });
    const context = await understandConversation(input); expect(context).not.toBeNull();
    await withConversationUnderstanding(context!, async () => expect((await resolveContextualAgent(input))?.id).toBe(chosen));
    expect((await q('SELECT current_agent_id FROM conversations WHERE id=?', [input.conversationId]))[0].current_agent_id).toBe(chosen);
    expect((await readStoredUnderstanding((await getPool())!, input))?.analysis.virtualAgentId).toBe(chosen);
    expect(mocks.model).toHaveBeenCalledOnce();
  });
  it('rejects a foreign agent supplied by the model without changing the conversation', async () => {
    const other = await createDisposableMerchant('semantic-agent-injection'); users.push(other.userId);
    const foreign = await addAgent('Foreign', 'sales', other.merchantId);
    mocks.model.mockImplementation(async messages => JSON.stringify({ ...JSON.parse(output(messages)), virtualAgentId: foreign }));
    expect(await understandConversation(input)).toBeNull();
    expect((await q('SELECT current_agent_id FROM conversations WHERE id=?', [input.conversationId]))[0].current_agent_id).toBeNull();
  });
  it.each(['specialization', 'availability', 'current agent'])('rejects a stale routing interpretation after %s changes during provider I/O', async change => {
    const id = await addAgent('نورة', 'تدريب');
    mocks.model.mockImplementation(async messages => {
      if (change === 'specialization') await q("UPDATE virtual_agents SET role='محاسبة' WHERE id=?", [id]);
      if (change === 'availability') await q('UPDATE virtual_agents SET is_active=0 WHERE id=?', [id]);
      if (change === 'current agent') await q('UPDATE conversations SET current_agent_id=? WHERE id=?', [id, input.conversationId]);
      return JSON.stringify({ ...JSON.parse(output(messages)), virtualAgentId: id });
    });
    expect(await understandConversation(input)).toBeNull();
  });
  it.each(['disabled', 'shift ended', 'deleted'])('rechecks chosen agent availability at assignment after it was %s', async change => {
    const id = await addAgent('نورة', 'تدريب'), fallback = await addAgent('بديل', 'مبيعات');
    await q('UPDATE conversations SET current_agent_id=? WHERE id=?', [id, input.conversationId]);
    mocks.model.mockImplementation(async messages => JSON.stringify({ ...JSON.parse(output(messages)), virtualAgentId: id }));
    const context = await understandConversation(input); expect(context).not.toBeNull();
    if (change === 'disabled') await q('UPDATE virtual_agents SET is_active=0 WHERE id=?', [id]);
    if (change === 'shift ended') await q("UPDATE virtual_agents SET shift_start='00:00',shift_end='00:00' WHERE id=?", [id]);
    if (change === 'deleted') await q('DELETE FROM virtual_agents WHERE id=?', [id]);
    await withConversationUnderstanding(context!, async () => expect((await resolveContextualAgent(input))?.id).toBe(fallback));
    await q('UPDATE virtual_agents SET is_active=0 WHERE merchant_id=?', [input.merchantId]);
    await withConversationUnderstanding(context!, async () => expect(await resolveContextualAgent(input)).toBeNull());
    expect((await q('SELECT current_agent_id FROM conversations WHERE id=?', [input.conversationId]))[0].current_agent_id).toBeNull();
  });
  it('ignores a foreign saved current agent and retains old sealed interpretations without routing fields', async () => {
    const other = await createDisposableMerchant('semantic-old-agent'); users.push(other.userId);
    const foreign = await addAgent('Foreign', 'sales', other.merchantId), own = await addAgent('نورة', 'تدريب');
    await q('UPDATE conversations SET current_agent_id=? WHERE id=?', [foreign, input.conversationId]);
    const context = await understandConversation(input); expect(context!.analysis).not.toHaveProperty('virtualAgentId');
    expect((await readStoredUnderstanding((await getPool())!, input))?.analysis).toEqual(context!.analysis);
    await withConversationUnderstanding(context!, async () => expect((await resolveContextualAgent(input))?.id).toBe(own));
  });
  it.each(['handoff', 'source changed', 'new incoming', 'wrong phone', 'memory forgotten', 'history changed', 'result tampered'])('does not assign an agent after conversation authority changes: %s', async change => {
    const id = await addAgent('نورة', 'تدريب');
    mocks.model.mockImplementation(async messages => JSON.stringify({ ...JSON.parse(output(messages)), virtualAgentId: id }));
    const context = await understandConversation(input); expect(context).not.toBeNull();
    if (change === 'handoff') await q('UPDATE conversations SET human_takeover=1 WHERE id=?', [input.conversationId]);
    if (change === 'source changed') await q("UPDATE messages SET content='انتظر' WHERE id=?", [input.incomingMessageId]);
    if (change === 'new incoming') await incoming('غيرت رأيي');
    if (change === 'memory forgotten') await q('INSERT INTO customer_profiles(merchant_id,customer_phone,memory_forget_before_message_id) VALUES (?,?,?)', [input.merchantId, input.customerPhone, input.incomingMessageId - 1]);
    if (change === 'history changed') await q("UPDATE messages SET content='محتوى تغير' WHERE conversationId=? AND direction='outgoing'", [input.conversationId]);
    if (change === 'result tampered') await q("UPDATE ai_conversation_understanding SET result_json=JSON_SET(result_json,'$.virtualAgentId',999) WHERE merchant_id=?", [input.merchantId]);
    const request = change === 'wrong phone' ? { ...input, customerPhone: '966500000999' } : input;
    await withConversationUnderstanding(context!, async () => { await expect(resolveContextualAgent(request)).rejects.toThrow(); });
    expect((await q('SELECT current_agent_id FROM conversations WHERE id=?', [input.conversationId]))[0].current_agent_id).toBeNull();
  });
  it('uses the persisted sealed agent choice rather than an altered in-memory interpretation', async () => {
    const chosen = await addAgent('نورة', 'تدريب'), altered = await addAgent('محاسب', 'مالية');
    mocks.model.mockImplementation(async messages => JSON.stringify({ ...JSON.parse(output(messages)), virtualAgentId: chosen }));
    const context = await understandConversation(input); expect(context).not.toBeNull();
    await withConversationUnderstanding({ ...context!, analysis: { ...context!.analysis, virtualAgentId: altered } }, async () => {
      expect((await resolveContextualAgent(input))?.id).toBe(chosen);
    });
  });
  it('keeps historical seals readable without message timestamps or the optional follow-up field', async () => {
    const profileId=Number((await q('INSERT INTO customer_profiles(merchant_id,customer_phone) VALUES(?,?)',[input.merchantId,input.customerPhone])).insertId);
    const context = await understandConversation(input); expect(context).not.toBeNull();
    const [row] = await q('SELECT * FROM ai_conversation_understanding WHERE merchant_id=?', [input.merchantId]);
    const decode = (value: any) => typeof value === 'string' ? JSON.parse(value) : value;
    const evidence = decode(row.message_evidence).map(({ id, role, digest }: any) => ({ id, role, digest }));
    // MySQL JSON normalizes key order; historical writers hashed the schema-parsed order.
    const analysis = context!.analysis;
    analysis.qualification!.policyVersion=1;
    delete analysis.qualification!.expiresAt;
    delete analysis.qualification!.productFit;
    expect(analysis).not.toHaveProperty('followup');
    const digest = createHash('sha256').update(JSON.stringify({ source: row.source_digest, context: row.context_digest, evidence, analysis })).digest('hex');
    await q('UPDATE ai_conversation_understanding SET result_json=?,message_evidence=?,result_digest=? WHERE merchant_id=?', [JSON.stringify(analysis),JSON.stringify(evidence), digest, input.merchantId]);
    expect((await readStoredUnderstanding((await getPool())!, input))?.analysis).toEqual(context!.analysis);
    const historical=(await leadQualificationHistory(input.merchantId,profileId)).history[0];
    expect(Date.parse(historical.expiresAt)-Date.parse(historical.recordedAt)).toBe(30*86400000);
    expect(historical.score).not.toHaveProperty('expiresAt');
  });
});
