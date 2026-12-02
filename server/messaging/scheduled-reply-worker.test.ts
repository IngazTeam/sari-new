import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPool: vi.fn(),
  createMessage: vi.fn(),
  getWhatsAppInstanceById: vi.fn(),
  assertRuntimeSchema: vi.fn(),
  sendMerchantWhatsApp: vi.fn(),
  canSendConversationReply: vi.fn(),
  stageInteraction: vi.fn(),
  finishInteractionDelivery: vi.fn(),
  persistInboundReplyPlan: vi.fn(),
  currentInboundExecution: vi.fn(),
  assertReplyMediaProvenance: vi.fn(),
  markGreenApiLiveReplyActive: vi.fn(),
  sendTypingWithCredentials: vi.fn(),
  logDelivery: vi.fn(),
}));

vi.mock('../db/connection', () => ({
  getPool: mocks.getPool,
}));

vi.mock('../db', () => ({
  createMessage: mocks.createMessage,
  getWhatsAppInstanceById: mocks.getWhatsAppInstanceById,
}));

vi.mock('../db/schema-readiness', () => ({
  assertRuntimeSchema: mocks.assertRuntimeSchema,
}));

vi.mock('../channels/whatsapp/service', () => ({
  sendMerchantWhatsApp: mocks.sendMerchantWhatsApp,
}));

vi.mock('../ai/conversation-handoff', () => ({
  canSendConversationReply: mocks.canSendConversationReply,
}));

vi.mock('../ai/interaction-jobs', () => ({
  stageInteraction: mocks.stageInteraction,
  finishInteractionDelivery: mocks.finishInteractionDelivery,
}));

vi.mock('./inbound-jobs', () => ({
  persistInboundReplyPlan: mocks.persistInboundReplyPlan,
  InboundLeaseLostError: class InboundLeaseLostError extends Error {
    constructor() {
      super('Inbound execution lease lost');
      this.name = 'InboundLeaseLostError';
    }
  },
}));

vi.mock('./inbound-context', () => ({
  currentInboundExecution: mocks.currentInboundExecution,
}));

vi.mock('./reply-media-provenance', () => ({
  assertReplyMediaProvenance: mocks.assertReplyMediaProvenance,
}));

vi.mock('../whatsapp/green-api-safety', () => ({
  markGreenApiLiveReplyActive: mocks.markGreenApiLiveReplyActive,
  resolveGreenApiBaseUrl: (u: string | null | undefined) => u || 'https://api.green-api.com',
}));

vi.mock('../whatsapp', () => ({
  sendTypingWithCredentials: mocks.sendTypingWithCredentials,
}));

vi.mock('../routers-monitor', () => ({
  logDelivery: mocks.logDelivery,
}));

import { dispatchReplyPlan, type ReplyPlan } from './reply-plan';
import {
  claimDueScheduledReply,
  processScheduledReplyJob,
  recoverExpiredScheduledReplies,
  setScheduledReplyWorkerActiveForTest,
  type ScheduledReplyJob,
} from './scheduled-reply-worker';

function makePlan(bubbleCount = 2, ownershipVersion = 3): ReplyPlan {
  const effects = Array.from({ length: bubbleCount }, (_, idx) => ({
    to: '966501234567',
    kind: 'text' as const,
    text: idx === 0 ? 'أهلاً بك!' : 'كيف أقدر أخدمك اليوم؟',
    merchantId: 15,
    instanceRecordId: 8,
    idempotencyKey: `event:v1:15:green:evt-1:reply_b${idx}`,
  }));
  return {
    version: 2,
    conversationId: 101,
    incomingMessageId: 505,
    ownershipVersion,
    effects,
  };
}

function makePool(overrides?: {
  humanTakeover?: number;
  activeTakeoverRows?: number;
  completeAffectedRows?: number;
  leaseOwned?: boolean;
  inboundLeaseOwned?: boolean;
}) {
  const executed: Array<{ sql: string; params: any[] }> = [];
  const queried: Array<{ sql: string; params: any[] }> = [];

  const execImpl = vi.fn(async (sql: string, params: any[] = []) => {
    executed.push({ sql, params });
    if (sql.includes('SELECT id FROM whatsapp_inbound_jobs')) {
      return [overrides?.inboundLeaseOwned === false ? [] : [{ id: 400 }]];
    }
    if (sql.includes('SELECT id FROM whatsapp_scheduled_replies')) {
      return [overrides?.leaseOwned === false ? [] : [{ id: 77 }]];
    }
    if (sql.includes('SELECT human_takeover AS humanTakeover FROM conversations')) {
      return [[{ humanTakeover: overrides?.humanTakeover ?? 0 }]];
    }
    if (sql.includes('SELECT id FROM conversations WHERE id = ? AND merchantId = ? AND human_takeover = 1')) {
      const count = overrides?.activeTakeoverRows ?? (overrides?.humanTakeover ? 1 : 0);
      return [count > 0 ? [{ id: 101 }] : []];
    }
    if (sql.includes('INSERT INTO whatsapp_scheduled_replies')) {
      return [{ insertId: 77 }];
    }
    if (sql.includes("SET status = 'completed'")) {
      return [{ affectedRows: overrides?.completeAffectedRows ?? 1 }];
    }
    return [{ affectedRows: 1 }];
  });

  const queryImpl = vi.fn(async (sql: string, params: any[] = []) => {
    queried.push({ sql, params });
    return [[]];
  });

  const conn = {
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(() => undefined),
    execute: execImpl,
    query: queryImpl,
  };

  const pool = {
    execute: execImpl,
    query: queryImpl,
    getConnection: vi.fn(async () => conn),
  };

  return { pool, conn, executed, queried };
}

beforeEach(() => {
  vi.clearAllMocks();
  setScheduledReplyWorkerActiveForTest(false);
  mocks.persistInboundReplyPlan.mockResolvedValue(undefined);
  mocks.stageInteraction.mockResolvedValue(undefined);
  mocks.finishInteractionDelivery.mockResolvedValue(undefined);
  mocks.assertReplyMediaProvenance.mockReturnValue(undefined);
  mocks.canSendConversationReply.mockResolvedValue(true);
  mocks.sendMerchantWhatsApp.mockResolvedValue({ accepted: true, status: 'sent', providerMessageId: 'out-1' });
  mocks.getWhatsAppInstanceById.mockResolvedValue({
    id: 8,
    merchantId: 15,
    instanceId: '7105112233',
    token: 'secret-token',
    apiUrl: 'https://api.green-api.com',
    provider: 'green_api',
    status: 'active',
  });
  mocks.createMessage.mockResolvedValue({ id: 9001 });
  mocks.sendTypingWithCredentials.mockResolvedValue(undefined);
  mocks.logDelivery.mockReturnValue(undefined);
  mocks.currentInboundExecution.mockReturnValue({
    id: 400,
    merchantId: 15,
    instanceId: 8,
    token: 'inbound-lease-1',
    eventKey: 'evt-key-1',
    partitionKey: 'part-key-1'.padEnd(64, '0'),
    sendOrdinal: 0,
    assertOwned: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  setScheduledReplyWorkerActiveForTest(false);
});

describe('Phase 3.1b — Decoupled Scheduled Reply Worker (Hardened)', () => {
  it('1. falls back to synchronous dispatch when worker is inactive or single-bubble zero-delay', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);

    const singlePlan = makePlan(1);
    const res1 = await dispatchReplyPlan(singlePlan, 0, {
      allowScheduledDispatch: true,
      humanPacing: false,
    });
    expect(res1).toBe('sent');
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledTimes(1);
    expect(executed.some((q) => q.sql.includes('INSERT INTO whatsapp_scheduled_replies'))).toBe(false);

    vi.clearAllMocks();
    mocks.getPool.mockResolvedValue(pool);
    mocks.canSendConversationReply.mockResolvedValue(true);
    mocks.sendMerchantWhatsApp.mockResolvedValue({ accepted: true, status: 'sent' });
    mocks.currentInboundExecution.mockReturnValue(null);

    const res2 = await dispatchReplyPlan(makePlan(1), 0, {
      allowScheduledDispatch: true,
      humanPacing: true,
    });
    expect(res2).toBe('sent');
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledTimes(1);
  });

  it('2. atomically verifies inbound lease and enqueues non-blocking scheduled reply without sleeping', async () => {
    const { pool, conn, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);
    setScheduledReplyWorkerActiveForTest(true);

    const start = Date.now();
    const res = await dispatchReplyPlan(makePlan(2), 5000, {
      allowScheduledDispatch: true,
      humanPacing: true,
      responseText: 'أهلاً بك!\nكيف أقدر أخدمك اليوم؟',
      typingTarget: '966501234567',
    });
    const elapsed = Date.now() - start;

    expect(res).toBe('scheduled');
    expect(elapsed).toBeLessThan(1000);
    expect(mocks.sendMerchantWhatsApp).not.toHaveBeenCalled();
    expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(executed.some((q) => q.sql.includes('SELECT id FROM whatsapp_inbound_jobs') && q.sql.includes('FOR UPDATE'))).toBe(true);

    const insertCall = executed.find((q) => q.sql.includes('INSERT INTO whatsapp_scheduled_replies'));
    expect(insertCall).toBeDefined();
    expect(insertCall!.params).toContain(15);
    expect(insertCall!.params).toContain('966501234567');
    expect(insertCall!.params).toContain(5000);
  });

  it('3. suppresses immediately before enqueue if human takeover occurred', async () => {
    const { pool, executed } = makePool({ humanTakeover: 1, activeTakeoverRows: 1 });
    mocks.getPool.mockResolvedValue(pool);
    setScheduledReplyWorkerActiveForTest(true);

    const res = await dispatchReplyPlan(makePlan(2), 3000, {
      allowScheduledDispatch: true,
      humanPacing: true,
    });

    expect(res).toBe('human_takeover');
    expect(mocks.finishInteractionDelivery).toHaveBeenCalledWith(expect.any(Object), false);
    expect(executed.some((q) => q.sql.includes('INSERT INTO whatsapp_scheduled_replies'))).toBe(false);
  });

  it('4. executes multi-bubble progression with Green API typing pulse, then completes bookkeeping & logDelivery on final bubble', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);
    const plan = makePlan(2);

    const jobBubble0 = {
      id: 77,
      merchant_id: 15,
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      inbound_job_id: 400,
      partition_key: 'p'.repeat(64),
      event_key: 'evt-1',
      reply_plan_json: plan,
      response_text: 'أهلاً بك!\nكيف أقدر أخدمك اليوم؟',
      typing_target: '966501234567',
      effect_index: 0,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-uuid-1',
    } as ScheduledReplyJob;

    const r0 = await processScheduledReplyJob(jobBubble0);
    expect(r0).toBe('rescheduled');
    expect(mocks.markGreenApiLiveReplyActive).toHaveBeenCalledWith('7105112233');
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledTimes(1);
    expect(mocks.sendTypingWithCredentials).toHaveBeenCalledWith(
      '7105112233',
      'secret-token',
      'https://api.green-api.com',
      '966501234567',
      { typingTime: 4000, typingType: 'text' },
    );
    const rescheduleQuery = executed.find((q) => q.sql.includes('SET effect_index = ?'));
    expect(rescheduleQuery).toBeDefined();
    expect(rescheduleQuery!.sql).toContain('lease_until > UTC_TIMESTAMP(3)');
    expect(rescheduleQuery!.params[0]).toBe(1);
    expect(rescheduleQuery!.params[1]).toBeGreaterThanOrEqual(1500);
    expect(rescheduleQuery!.params[1]).toBeLessThanOrEqual(2500);
    expect(mocks.createMessage).not.toHaveBeenCalled();

    // Execute final bubble (effect_index: 1)
    const jobBubble1 = { ...jobBubble0, effect_index: 1, lease_token: 'lease-uuid-2' } as ScheduledReplyJob;
    const r1 = await processScheduledReplyJob(jobBubble1);
    expect(r1).toBe('completed');
    expect(mocks.sendMerchantWhatsApp).toHaveBeenCalledTimes(2);
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 101,
      direction: 'outgoing',
      senderType: 'assistant',
      crmPurpose: 'service',
      content: 'أهلاً بك!\nكيف أقدر أخدمك اليوم؟',
    }));
    expect(executed.some((q) => q.sql.includes('UPDATE whatsapp_message_deliveries'))).toBe(true);
    expect(executed.some((q) => q.sql.includes('UPDATE messages SET isProcessed = 1 WHERE id = ? AND conversationId = ?'))).toBe(true);
    expect(mocks.logDelivery).toHaveBeenCalledWith(expect.objectContaining({
      merchantId: 15,
      instanceId: '7105112233',
      status: 'delivered',
      source: 'webhook',
    }));
    expect(mocks.finishInteractionDelivery).toHaveBeenCalledWith(plan, true);
  });

  it('5. suppresses mid-sequence after bubble 0 while persisting already-delivered bubble 0', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);
    mocks.canSendConversationReply.mockResolvedValueOnce(false);

    const plan = makePlan(2);
    const job = {
      id: 78,
      merchant_id: 15,
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      reply_plan_json: plan,
      response_text: 'أهلاً بك!\nكيف أقدر أخدمك اليوم؟',
      effect_index: 1,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-sup-1',
    } as ScheduledReplyJob;

    const r1 = await processScheduledReplyJob(job);
    expect(r1).toBe('suppressed');
    expect(mocks.sendMerchantWhatsApp).not.toHaveBeenCalled();
    // Bubble 0 WAS delivered before bubble 1 was suppressed -> persist bubble 0 & finish interaction positively
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 101,
      content: 'أهلاً بك!',
    }));
    expect(mocks.finishInteractionDelivery).toHaveBeenCalledWith(plan, true);
    expect(executed.some((q) => q.sql.includes('SET status = ?') && q.params[0] === 'suppressed')).toBe(true);
  });

  it('6. classifies pre-send guard codes (conversation_superseded / salla_cart_superseded) as suppressed at bubble 0', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);
    mocks.sendMerchantWhatsApp.mockResolvedValueOnce({
      accepted: false,
      status: 'failed',
      errorCode: 'salla_cart_superseded',
    });

    const plan = makePlan(1);
    const job = {
      id: 781,
      merchant_id: 15,
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      reply_plan_json: plan,
      response_text: 'أهلاً بك!',
      effect_index: 0,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-sup-2',
    } as ScheduledReplyJob;

    const res = await processScheduledReplyJob(job);
    expect(res).toBe('suppressed');
    expect(executed.some((q) => q.sql.includes('SET status = ?') && q.params[0] === 'suppressed' && q.params[1] === 'salla_cart_superseded')).toBe(true);
    expect(mocks.finishInteractionDelivery).toHaveBeenCalledWith(plan, false);
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });

  it('7. fails closed to review on !accepted WITHOUT suppressing ai_interaction_jobs', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);
    mocks.sendMerchantWhatsApp.mockResolvedValueOnce({
      accepted: false,
      status: 'failed',
      errorCode: 'provider_unreachable',
    });

    const job = {
      id: 79,
      merchant_id: 15,
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      reply_plan_json: makePlan(1),
      response_text: 'test',
      effect_index: 0,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-rev-1',
    } as ScheduledReplyJob;

    const res = await processScheduledReplyJob(job);
    expect(res).toBe('review');
    expect(executed.some((q) => q.sql.includes('SET status = ?') && q.params[0] === 'review' && q.params[1] === 'delivery_review_required')).toBe(true);
    expect(mocks.finishInteractionDelivery).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });

  it('8. transitions immediately to review if sendMerchantWhatsApp throws (e.g. WhatsAppDeliveryStateError)', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);
    mocks.sendMerchantWhatsApp.mockRejectedValueOnce(new Error('WhatsAppDeliveryStateError: unknown outcome'));

    const job = {
      id: 792,
      merchant_id: 15,
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      reply_plan_json: makePlan(1),
      response_text: 'test',
      effect_index: 0,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-err-1',
    } as ScheduledReplyJob;

    const res = await processScheduledReplyJob(job);
    expect(res).toBe('review');
    expect(executed.some((q) => q.sql.includes('SET status = ?') && q.params[0] === 'review' && q.params[1] === 'delivery_outcome_unknown')).toBe(true);
    expect(mocks.finishInteractionDelivery).not.toHaveBeenCalled();
  });

  it('9. recovers expired sending leases to review with worker_interrupted', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);

    const count = await recoverExpiredScheduledReplies();
    expect(count).toBe(1);
    const update = executed.find((q) => q.sql.includes("SET status = 'review'") && q.sql.includes("last_error = 'worker_interrupted'"));
    expect(update).toBeDefined();
    expect(update!.sql).toContain("status = 'sending' AND lease_until < UTC_TIMESTAMP(3)");
  });

  it('10. suppresses jobs with invalid ownershipVersion', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);

    const invalidPlan = makePlan(1, -1);
    const job = {
      id: 80,
      merchant_id: 15,
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      reply_plan_json: invalidPlan,
      response_text: 'test',
      effect_index: 0,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-inv-1',
    } as ScheduledReplyJob;

    const res = await processScheduledReplyJob(job);
    expect(res).toBe('suppressed');
    expect(mocks.sendMerchantWhatsApp).not.toHaveBeenCalled();
    expect(executed.some((q) => q.sql.includes('SET status = ?') && q.params[0] === 'suppressed' && q.params[1] === 'invalid_reply_plan')).toBe(true);
    expect(mocks.finishInteractionDelivery).toHaveBeenCalledWith(invalidPlan, false);
  });

  it('11. RED-TEAM: rejects cross-tenant mismatch between scheduled job row and reply plan', async () => {
    const { pool, executed } = makePool();
    mocks.getPool.mockResolvedValue(pool);

    const job = {
      id: 81,
      merchant_id: 999, // attacker / corrupted merchant mismatch (plan has merchantId: 15)
      instance_id: 8,
      conversation_id: 101,
      incoming_message_id: 505,
      reply_plan_json: makePlan(1),
      response_text: 'test',
      effect_index: 0,
      human_pacing: 1,
      status: 'sending',
      lease_token: 'lease-tenant-1',
    } as ScheduledReplyJob;

    const res = await processScheduledReplyJob(job);
    expect(res).toBe('suppressed');
    expect(mocks.sendMerchantWhatsApp).not.toHaveBeenCalled();
    expect(mocks.markGreenApiLiveReplyActive).not.toHaveBeenCalled();
    expect(executed.some((q) => q.sql.includes('SET status = ?') && q.params[0] === 'suppressed' && q.params[1] === 'tenant_mismatch')).toBe(true);
  });

  it('12. RED-TEAM: claimDueScheduledReply enforces per-partition FIFO against both scheduled_replies and inbound_jobs', async () => {
    const { pool, queried } = makePool();
    mocks.getPool.mockResolvedValue(pool);

    const claimed = await claimDueScheduledReply();
    expect(claimed).toBeNull();
    expect(queried.length).toBe(1);
    expect(queried[0].sql).toContain('FROM whatsapp_scheduled_replies earlier');
    expect(queried[0].sql).toContain("earlier.status IN ('sending', 'review')");
    expect(queried[0].sql).toContain('FROM whatsapp_inbound_jobs ij');
    expect(queried[0].sql).toContain("ij.status IN ('running', 'review')");
    expect(queried[0].sql).toContain('FOR UPDATE SKIP LOCKED');
  });
});
