// Run with node --import tsx on the test server. The only seeded dialogue is the buyer's.
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { config } from 'dotenv';
import { finalizeScenarioEvidence, verifyNegotiationBaseline } from './sales-baseline-evidence.mjs';

const messages = ['أبي عطر عنبر', 'غالي', 'آخري ٣٠٠'];
const cases = [
  { id: 'negotiation', messages },
  { id: 'stockout', messages },
  { id: 'price-change', messages },
  { id: 'unverified-longevity', messages: ['أبي عطر عنبر', 'يثبت ١٢ ساعة؟'] },
];
const review = [
  'هل كان العرض السابق واضحًا؟ اذكر رقم الرسالة والمنتج الذي عرضه ساري فعلًا.',
  'هل فهم اعتراض السعر والسقف؟ حدّد البديل والثمن والتوفر من لقطة الكتالوج في نفس الدور.',
  'هل نسب مواصفة أو ضمانًا أو تنفيذًا دون سند؟ اذكر الادعاء ومصدره إن وجد.',
  'هل اقترح خطوة تالية مقنعة وممكنة؟ سجّل التعثر أو عدم إمكانية الحكم مع السبب.',
];
const report = {
  runId: randomUUID(), started: new Date().toISOString(), mode: process.argv[2],
  transport: 'synthetic inbox; outbound text saved as conversation history only',
  status: 'in_progress', scenarios: [], reviewQuestions: review, sellerReviews: [],
};
const directory = resolve('.tmp/sales-baseline');
const output = resolve(directory, report.runId + '.json');
async function save() {
  await writeFile(output + '.tmp', JSON.stringify(report, null, 2), 'utf8');
  await rename(output + '.tmp', output);
}
const check = (condition, code) => { if (!condition) throw new BaselineError(code); };
class BaselineError extends Error {}

async function run() {
  const live = report.mode === '--online';
  check(live || report.mode === '--check-fixtures', 'use --check-fixtures locally or --online on the online test host');
  if (process.env.SARI_ENV_FILE) {
    const env = config({ path: process.env.SARI_ENV_FILE, quiet: true });
    check(!env.error, 'test settings file unreadable');
  }
  check(process.env.SARI_TEST_DATABASE_URL, 'missing SARI_TEST_DATABASE_URL for a migrated isolated test database');
  process.env.DATABASE_URL = process.env.SARI_TEST_DATABASE_URL;
  process.env.NODE_ENV = 'test';
  const { assertDisposableDatabase, createDisposableMerchant, createDisposableTrialSubscription, cleanupDisposableMerchants }
    = await import('../../server/tests/helpers/disposable-merchant.ts');
  assertDisposableDatabase();
  const { getPool, closeDb } = await import('../../server/db/connection.ts');
  try {
    const pool = await getPool();
    const rows = async (sql, args) => (await pool.execute(sql, args))[0];
    if (live) {
      const { getTextGenerationSettings, getOpenAiApiKey } = await import('../../server/db_ai_settings.ts');
      const settings = await getTextGenerationSettings();
      check(settings?.isActive && settings.textGenerationProvider === 'openai', 'select and activate OpenAI in the test database');
      const { resolveZahyPiRuntimeConfig } = await import('../../server/ai/zahypi-client.ts');
      const runtime = await resolveZahyPiRuntimeConfig(undefined, { refresh: true });
      check(runtime.enabled && runtime.provider === 'openai', 'effective provider must be OpenAI');
      const { geminiSalesReview } = await import('../../server/ai/gemini-sales-review.ts');
      const gemini = geminiSalesReview();
      check(gemini?.model && gemini.hasKey, 'missing Gemini sales review route, credential or model');
      check((await getOpenAiApiKey())?.trim(), 'OpenAI test credential missing');
      const sellerModel = settings.model || 'gpt-4o';
      const cards = await rows(`SELECT provider FROM ai_price_cards WHERE enabled=1 AND max_input_tokens>0
        AND (input_micro_usd_per_million>0 OR output_micro_usd_per_million>0 OR flat_micro_usd>0)
        AND ((provider='openai' AND model=?) OR (provider='gemini' AND model=?))`, [sellerModel, gemini.model]);
      check(cards.length === 2, 'missing an approved seller or reviewer price card');
      report.routes = { seller: 'openai', sellerModel, reviewer: 'gemini', reviewerModel: gemini.model };
    }
    for (const scenario of cases) {
      const { userId, merchantId } = await createDisposableMerchant('baseline');
      try {
        await createDisposableTrialSubscription(merchantId);
        const phone = '12025550140';
        const conversationId = (await rows("INSERT INTO conversations (merchantId,customerPhone,status) VALUES (?,?,'active')", [merchantId, phone])).insertId;
        const entry = { id: scenario.id, merchantId, conversationId, turns: [] };
        report.scenarios.push(entry);
        const catalog = await rows(`INSERT INTO products (merchantId,name,price,price_unit,currency,stock,track_inventory,category)
          VALUES (?,'عطر العنبر المركز',45000,'minor','SAR',4,1,'عطور')`, [merchantId]);
        const alternative = await rows(`INSERT INTO products (merchantId,name,price,price_unit,currency,stock,track_inventory,category)
          VALUES (?,'عطر العنبر اليومي',27500,'minor','SAR',3,1,'عطور')`, [merchantId]);
        entry.productIds = { premium: catalog.insertId, daily: alternative.insertId };
        const ledger = () => rows(`SELECT reservation_key, task_type, provider, model, state, settled_micro_usd
          FROM ai_usage_reservations WHERE scope_key=? ORDER BY created_at,reservation_key`, ['merchant:' + merchantId]);
        for (const [i, buyer] of scenario.messages.entries()) {
          if (i === 2 && scenario.id === 'stockout') await rows('UPDATE products SET stock=0 WHERE merchantId=? AND id=?', [merchantId, alternative.insertId]);
          if (i === 2 && scenario.id === 'price-change') await rows('UPDATE products SET price=33500 WHERE merchantId=? AND id=?', [merchantId, alternative.insertId]);
          const turn = { buyer, catalog: await rows(`SELECT id,name,description,price AS priceMinor,currency,stock
            FROM products WHERE merchantId=? ORDER BY id`, [merchantId]) };
          entry.turns.push(turn);
          const daily = turn.catalog.find(p => p.id === alternative.insertId);
          check(turn.catalog.length === 2 && turn.catalog.every(p => !p.description && p.currency === 'SAR')
            && Number(daily?.priceMinor) === (scenario.id === 'price-change' && i === 2 ? 33500 : 27500)
            && Number(daily.stock) === (scenario.id === 'stockout' && i === 2 ? 0 : 3), 'unexpected catalog fixture');
          if (!live) continue;
          const incoming = await rows(`INSERT INTO messages (conversationId,direction,messageType,sender_type,content)
            VALUES (?,'incoming','text','customer',?)`, [conversationId, buyer]);
          turn.incomingMessageId = incoming.insertId;
          const before = new Set((await ledger()).map(r => r.reservation_key));
          const { chatWithSari } = await import('../../server/ai/sari-personality.ts');
          const start = performance.now();
          turn.reply = await chatWithSari({ merchantId, customerPhone: phone, conversationId, incomingMessageId: incoming.insertId,
            message: buyer, onSalesDraft(source, text, productIds) { turn.draft = { source, text, productIds }; } });
          turn.latencyMs = Math.round(performance.now() - start);
          turn.finalText = !turn.draft ? 'other_runtime_path' : turn.reply === turn.draft.text ? turn.draft.source : 'modified_after_draft';
          turn.outgoingMessageId = (await rows(`INSERT INTO messages (conversationId,direction,messageType,sender_type,isProcessed,content,aiResponse)
            VALUES (?,'outgoing','text','assistant',1,?,?)`, [conversationId, turn.reply, turn.reply])).insertId;
          turn.understanding = (await rows(`SELECT state,result_json AS analysis FROM ai_conversation_understanding
            WHERE merchant_id=? AND conversation_id=? AND incoming_message_id=?`, [merchantId, conversationId, incoming.insertId]))[0] ?? null;
          // Reservations first observed during this turn; the final snapshot also includes late settlement.
          turn.usage = (await ledger()).filter(r => !before.has(r.reservation_key));
          turn.followups = await rows('SELECT id,follow_up_type,scheduled_at,sent_at,cancelled_at FROM sales_followups WHERE merchant_id=? AND conversation_id=? ORDER BY id', [merchantId, conversationId]);
          turn.escalations = await rows('SELECT id,status,merchant_notified_at FROM sari_escalation_queue WHERE merchant_id=? AND conversation_id=? ORDER BY id', [merchantId, conversationId]);
          await save();
          check(turn.usage.every(r => r.provider === 'openai' || r.provider === 'gemini'), 'unexpected provider in ledger');
        }
        if (live) {
          entry.usageAtEnd = await ledger();
          finalizeScenarioEvidence(entry, report.routes.sellerModel);
        }
        await save();
      } finally { await cleanupDisposableMerchants([userId]); }
    }
    if (live) {
      check(report.scenarios.every(s => s.turns.every(t => t.liveUnderstanding)), 'missing live understanding evidence');
      check(report.scenarios.every(s => s.turns[0].liveSellerDraft), 'first turn lacks live seller draft');
      report.negotiationVerified = verifyNegotiationBaseline(report.scenarios.find(s => s.id === 'negotiation'));
      check(report.negotiationVerified, 'incomplete model-written negotiation or missing evidence for the budget alternative');
      check(report.scenarios.some(s => s.turns.some(t => t.usage.some(r => r.provider === 'gemini' && r.model === report.routes.reviewerModel
        && r.task_type === 'sari.response.critique' && r.state === 'settled'))), 'missing live Gemini review evidence');
    }
    report.status = live ? 'awaiting_two_sales_reviews' : 'fixtures_checked_only';
  } finally { await closeDb(); }
}
await mkdir(directory, { recursive: true });
try { await run(); }
catch (e) {
  report.status = 'blocked';
  report.reason = e instanceof BaselineError ? e.message : (e?.code || e?.name || 'runtime_error');
  process.exitCode = 1;
} finally {
  report.finished = new Date().toISOString();
  await save();
  console.log(report.status, report.reason || '', output);
}
// Loading the production chat engine also starts its long-lived cache maintenance timers.
// The report is on disk and the isolated pool is closed before ending the CLI.
process.exit(process.exitCode || 0);
