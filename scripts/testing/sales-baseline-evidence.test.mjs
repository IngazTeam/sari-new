import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeScenarioEvidence } from './sales-baseline-evidence.mjs';

const model = 'test-seller';
const row = (id, task) => ({ reservation_key: id, task_type: task, model, provider: 'openai', state: 'settled' });
const intent = row('i', 'sari.customer.intent');
const reply = row('s', 'sari.reply');
const turn = () => ({ draft: { source: 'model' }, finalText: 'model', understanding: { state: 'ready' }, usage: [intent, reply] });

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
