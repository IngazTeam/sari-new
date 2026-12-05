import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeScenarioEvidence, verifyNegotiationBaseline } from './sales-baseline-evidence.mjs';

const model = 'test-seller';
const row = (id, task) => ({ reservation_key: id, task_type: task, model, provider: 'openai', state: 'settled' });
const intent = row('i', 'sari.customer.intent');
const reply = row('s', 'sari.reply');
const turn = () => ({ draft: { source: 'model' }, finalText: 'model', understanding: { state: 'ready' }, usage: [intent, reply] });

test('verifies all three model replies against the delivered offer, live price and ceiling', () => {
  const original = { id:1, name:'عطر مركز', currency:'SAR', priceMinor:45000, stock:4 };
  const alternative = { id:2, name:'عطر يومي', currency:'SAR', priceMinor:27500, stock:3 };
  const entry = { id:'negotiation', productIds:{premium:1,daily:2}, allBuyerRepliesVerifiedAsModelText:true,
    turns:[{liveUnderstanding:true,catalog:[original,alternative],reply:original.name,outgoingMessageId:2},
      {liveUnderstanding:true,understanding:{analysis:{objection:'price'}},reply:'وش الحد؟',outgoingMessageId:4},
      {liveUnderstanding:true,catalog:[original,alternative],reply:'عطر يومي بسعر ٢٧٥ ريال بدل عطر مركز. يناسبك؟',understanding:{analysis:{
        budgetAlternative:{offerMessageId:2,offeredProductId:1,alternativeProductId:2,currency:'SAR'},
        qualification:{ productFit:[{productId:2,priceEvidence:{currency:'SAR',unitMinor:27500,ceilingMinor:30000}}] }}}}] };
  assert.equal(verifyNegotiationBaseline(entry),true);
  for(const change of [
    e=>{e.allBuyerRepliesVerifiedAsModelText=false;}, e=>{e.turns[2].catalog[1].stock=0;},
    e=>{e.turns[2].catalog[1].priceMinor=33500;}, e=>{e.turns[2].understanding.analysis.budgetAlternative.offerMessageId=4;},
    e=>{e.turns[2].reply='وش ميزانيتك؟';}, e=>{e.turns[1].liveUnderstanding=false;},
    e=>{e.turns[2].reply='عطر يومي بسعر ٣٧٥ ريال بدل عطر مركز';},
  ]) {
    const copy=structuredClone(entry);
    change(copy);
    assert.equal(verifyNegotiationBaseline(copy), false);
  }
});

test('attributes late settlement to the original turn', () => {
  const entry = { turns: [{ ...turn(), usage: [intent, { ...reply, state: 'reserved' }] }], usageAtEnd: [intent, reply] };
  finalizeScenarioEvidence(entry, model);
  assert.equal(entry.allBuyerRepliesVerifiedAsModelText, true);
  assert.equal(entry.turns[0].liveUnderstanding, true);
  assert.equal(entry.turns[0].usage[1].state, 'settled');
});

test('a model call on the previous turn does not certify a catalog reply', () => {
  const second = { ...turn(), draft: { source: 'catalog' }, finalText: 'catalog', usage: [] };
  const entry = { turns: [turn(), second], usageAtEnd: [intent, reply] };
  finalizeScenarioEvidence(entry, model);
  assert.equal(second.liveSellerDraft, false);
  assert.equal(entry.allBuyerRepliesVerifiedAsModelText, false);
});

test('a rewritten draft, another provider or model, or an unsettled reservation cannot verify final seller text', () => {
  for (const change of [{ finalText: 'modified_after_draft' }, { provider: 'gemini' }, { model: 'other' }, { state: 'reserved' }]) {
    const entry = { turns: [{ ...turn(), finalText: change.finalText ?? 'model' }], usageAtEnd: [intent, { ...reply, ...change }] };
    finalizeScenarioEvidence(entry, model);
    assert.equal(entry.allBuyerRepliesVerifiedAsModelText, false);
  }
  const empty = { turns: [], usageAtEnd: [] };
  finalizeScenarioEvidence(empty, model);
  assert.equal(empty.allBuyerRepliesVerifiedAsModelText, false);
});
