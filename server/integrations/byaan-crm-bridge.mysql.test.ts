import {
  beforeEach,
  afterEach,
  afterAll,
  describe,
  it,
  expect,
  vi,
} from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { getPool, closeDb } from "../db/connection";
import {
  assertDisposableDatabase,
  createDisposableMerchant,
  cleanupDisposableMerchants,
} from "../tests/helpers/disposable-merchant";
import {
  encryptSecret,
  isEncryptedSecret,
  decryptSecret,
} from "../security/secrets";
import {
  configureCrmBridge,
  collectCrmConversation,
  runCrmOutboxBatch,
  executeCrmCommand,
  crmCapabilities,
  authorizeCrmFollowup,
} from "./byaan-crm-bridge";
import { createMessage } from "../db";
const transport = vi.hoisted(() => ({ post: vi.fn(), pin: vi.fn() }));
vi.mock("axios", () => ({ default: { post: transport.post } }));
vi.mock("./byaan-security", async original => ({
  ...(await original<typeof import("./byaan-security")>()),
  createPinnedByaanHttpsAgent: transport.pin,
}));
describe.skipIf(!process.env.DATABASE_URL)("CRM bridge SQL boundary", () => {
  let merchantId: number,
    userId: number,
    conversationId: number,
    binding: string;
  const q = async (sql: string, args: any[] = []): Promise<any> =>
    (await (await getPool())!.execute(sql, args))[0];
  const configure = async (enabled = true) =>
    configureCrmBridge(merchantId, {
      enabled,
      binding_version: binding,
      contract: "sari-crm/1",
      configuration_id: randomUUID(),
      expected_revision: (await crmCapabilities(merchantId)).revision,
    });
  const message = async (
    content = "Interested in the course",
    purpose: "sales" | "service" | undefined = "sales"
  ) =>
    createMessage({
      conversationId,
      direction: "incoming",
      senderType: "customer",
      messageType: "text",
      content,
      crmPurpose: purpose,
    });
  const rows = () =>
    q("SELECT * FROM byaan_crm_outbox WHERE merchant_id=? ORDER BY id", [
      merchantId,
    ]);
  const followup = async (messageId: number) =>
    (
      await q(
        "INSERT INTO sales_followups (merchant_id,conversation_id,customer_phone,follow_up_type,scheduled_at,message_text,anchor_message_id) VALUES (?,?,'966500000071','customer_requested',TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP()),'Requested follow-up',?)",
        [merchantId, conversationId, messageId]
      )
    ).insertId;
  beforeEach(async () => {
    assertDisposableDatabase();
    vi.clearAllMocks();
    ({ merchantId, userId } = await createDisposableMerchant("crm-bridge"));
    binding = randomUUID();
    const domain = `crm-${merchantId}.example.test`;
    await q(
      "INSERT INTO byaan_connections (merchant_id,tenant_domain,api_base_url,webhook_secret,is_active,sync_status,verified_at) VALUES (?,?,?,?,1,'active',UTC_TIMESTAMP())",
      [
        merchantId,
        domain,
        `https://${domain}/api/sari`,
        encryptSecret("synthetic-crm-signing-material-not-live"),
      ]
    );
    const c = await q(
      "INSERT INTO conversations (merchantId,customerPhone,customerName,status) VALUES (?,'966500000071','Local customer','active')",
      [merchantId]
    );
    conversationId = c.insertId;
    transport.pin.mockResolvedValue({});
    transport.post.mockImplementation(async (_url, body) => ({
      status: 202,
      data: {
        accepted: true,
        event_id: JSON.parse(body.toString()).event_id,
        state: "applied",
        reason: null,
        applied: true,
      },
    }));
  });
  afterEach(async () => {
    await q("DELETE FROM byaan_crm_streams WHERE merchant_id=?", [merchantId]);
    await cleanupDisposableMerchants([userId]);
  });
  afterAll(closeDb);
  it('applies ordered encrypted Byaan results exactly once without inventing a native sale',async()=>{
    await configure(); const m=await message();
    const {acceptCrmPurchaseResult,readCrmPurchaseFacts}=await import('./byaan-crm-bridge');
    const {conversationHandoffSummary,canSendConversationReply}=await import('../ai/conversation-handoff');
    const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
    const fact={state:'paid',fulfilled:true,goal_key:'c'.repeat(64)};
    const input={result_id:randomUUID(),binding_version:binding,purchase_reference:randomUUID(),revision:1,conversation_id:`conv_${conversationId}`,fact,fact_hash:digest(fact)};
    const receipt=await acceptCrmPurchaseResult(merchantId,input);
    expect(receipt).toEqual({applied:true,result_id:input.result_id,revision:1,binding_version:binding,fact_hash:input.fact_hash});
    expect(await acceptCrmPurchaseResult(merchantId,input)).toEqual(receipt);
    const stored=await q('SELECT * FROM byaan_crm_purchase_results WHERE merchant_id=?',[merchantId]);
    expect(stored).toHaveLength(1); expect(isEncryptedSecret(stored[0].payload)).toBe(true);
    expect(await canSendConversationReply((await getPool())!,merchantId,{conversationId,version:0,incomingMessageId:m!.id})).toBe(false);
    await expect(acceptCrmPurchaseResult(merchantId,{...input,revision:2})).rejects.toThrow('crm_result_conflict');
    await expect(acceptCrmPurchaseResult(merchantId,{...input,result_id:randomUUID(),revision:3})).rejects.toThrow('crm_result_sequence');
    const refund={state:'refunded',fulfilled:false,goal_key:fact.goal_key};
    await acceptCrmPurchaseResult(merchantId,{...input,result_id:randomUUID(),revision:2,fact:refund,fact_hash:digest(refund)});
    const summary=await conversationHandoffSummary(merchantId,conversationId);
    expect(summary.purchaseFacts).toBeUndefined();
    expect(await readCrmPurchaseFacts(merchantId,conversationId,0)).toEqual([{reference:input.purchase_reference,revision:2,...refund}]);
    const receiptRows=await q('SELECT id,payload FROM byaan_crm_purchase_results WHERE merchant_id=? ORDER BY revision DESC LIMIT 1',[merchantId]);
    await q('UPDATE byaan_crm_purchase_results SET payload=? WHERE id=?',['broken',receiptRows[0].id]);
    await expect(readCrmPurchaseFacts(merchantId,conversationId,0)).rejects.toThrow();
    await q('UPDATE byaan_crm_purchase_results SET payload=? WHERE id=?',[receiptRows[0].payload,receiptRows[0].id]);
    await expect(acceptCrmPurchaseResult(merchantId,{...input,result_id:randomUUID(),binding_version:randomUUID()})).rejects.toThrow('crm_binding_changed');
    await expect(acceptCrmPurchaseResult(merchantId,{...input,result_id:randomUUID(),conversation_id:'conv_9999999999'})).rejects.toThrow('crm_result_conversation');
    expect(await readCrmPurchaseFacts(merchantId,conversationId,m!.id)).toEqual([]);
    const next=await message('What happens after my refund?');
    expect(await canSendConversationReply((await getPool())!,merchantId,{conversationId,version:0,incomingMessageId:next!.id})).toBe(true);
    await configure(false); expect(await readCrmPurchaseFacts(merchantId,conversationId,0)).toEqual([]);
  });
  const resumeWithGoal = async () => {
    await configure();
    const m = await message();
    await collectCrmConversation(merchantId, conversationId);
    const reference = randomUUID();
    await executeCrmCommand(merchantId, {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId}`,
      action: "takeover",
      expected_version: 1,
      last_message_id: m!.id,
      reviewed: true,
    });
    await executeCrmCommand(merchantId, {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId}`,
      action: "resume",
      expected_version: 2,
      last_message_id: m!.id,
      reviewed: true,
      context_reference: reference,
    });
    let fingerprint = "a".repeat(64);
    transport.post.mockImplementation(async (_url, body) => ({
      status: 200,
      data: {
        ...JSON.parse(body.toString()),
        context: {
          goal: { title: "Reviewed course goal", state: "open" },
          goal_key: 'c'.repeat(64),
          fingerprint,
        },
        valid_until: new Date(Date.now() + 120000).toISOString(),
      },
    }));
    return {
      reference,
      messageId: m!.id,
      change: () => {
        fingerprint = "b".repeat(64);
      },
    };
  };
  it('never uses a purchase for another CRM goal in the same conversation',async()=>{
    await resumeWithGoal();
    const {acceptCrmPurchaseResult}=await import('./byaan-crm-bridge');
    const {conversationHandoffSummary}=await import('../ai/conversation-handoff');
    const publish=async(goalKey:string)=>{
      const fact={state:'paid',fulfilled:true,goal_key:goalKey};
      await acceptCrmPurchaseResult(merchantId,{result_id:randomUUID(),purchase_reference:randomUUID(),revision:1,
        binding_version:binding,conversation_id:`conv_${conversationId}`,fact,fact_hash:createHash('sha256').update(JSON.stringify(fact)).digest('hex')});
    };
    await publish('d'.repeat(64));
    expect((await conversationHandoffSummary(merchantId,conversationId)).purchaseFacts).toBeUndefined();
    await publish('c'.repeat(64));
    const summary=await conversationHandoffSummary(merchantId,conversationId);
    expect(summary.purchaseFacts).toHaveLength(1);
    expect(summary.purchaseFacts![0].state).toBe('paid');
    expect(summary.purchaseFacts![0]).not.toHaveProperty('goal_key');
  });
  it("uses a reviewed live CRM goal and rejects a stale proof at the last reply boundary", async () => {
    const fixture = await resumeWithGoal();
    const { readCrmHandoffContext, validateCrmReplyContext } =
      await import("./byaan-crm-context");
    const context = await readCrmHandoffContext(merchantId, conversationId);
    expect(context!.goal).toEqual({
      title: "Reviewed course goal",
      state: "open",
    });
    expect(context!.proof.reference).toBe(fixture.reference);
    expect(
      await validateCrmReplyContext(merchantId, conversationId, context!.proof)
    ).toBe(true);
    expect(await validateCrmReplyContext(merchantId, conversationId)).toBe(
      false
    );
    expect(
      await validateCrmReplyContext(merchantId, conversationId, {
        ...context!.proof,
        valid_until: new Date(0).toISOString(),
      })
    ).toBe(false);
    fixture.change();
    expect(
      await validateCrmReplyContext(merchantId, conversationId, context!.proof)
    ).toBe(false);
    transport.post.mockResolvedValue({ status: 403, data: {} });
    expect(
      await validateCrmReplyContext(merchantId, conversationId, context!.proof)
    ).toBe(false);
  });
  it("carries the exact goal proof into a durable native reply plan without persisting goal text", async () => {
    await resumeWithGoal();
    const { withInboundExecution } =
      await import("../messaging/inbound-context");
    const { conversationHandoffSummary, handoffPrompt } =
      await import("../ai/conversation-handoff");
    const { buildReplyPlan } = await import("../messaging/reply-plan");
    await withInboundExecution(
      {
        id: 1,
        merchantId,
        instanceId: 1,
        token: "synthetic",
        eventKey: "synthetic",
        partitionKey: "synthetic",
        sendOrdinal: 0,
        assertOwned: async () => {},
      },
      async () => {
        const summary = await conversationHandoffSummary(
          merchantId,
          conversationId
        );
        expect(summary.crmGoal?.title).toBe("Reviewed course goal");
        expect(handoffPrompt(summary)).toContain("Reviewed course goal");
        const plan = buildReplyPlan({
          merchantId,
          instanceId: 1,
          providerAccount: "fixture",
          eventId: "fixture",
          conversationId,
          to: "966500000071",
          text: "Reply",
          ownershipVersion: 1,
        });
        expect(plan.crmContext?.ownership_version).toBe(3);
        expect(JSON.stringify(plan)).not.toContain("Reviewed course goal");
      }
    );
    const history = (
      await q("SELECT agent_history FROM conversations WHERE id=?", [
        conversationId,
      ])
    )[0].agent_history;
    expect(String(history)).not.toContain("Reviewed course goal");
  });
  it("rejects a wrong CRM receipt and clears context after ownership transfer", async () => {
    const fixture = await resumeWithGoal();
    const { readCrmHandoffContext, validateCrmReplyContext } =
      await import("./byaan-crm-context");
    const context = await readCrmHandoffContext(merchantId, conversationId);
    transport.post.mockResolvedValue({
      status: 200,
      data: { request_id: randomUUID() },
    });
    expect(
      await validateCrmReplyContext(merchantId, conversationId, context!.proof)
    ).toBe(false);
    await executeCrmCommand(merchantId, {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId}`,
      action: "takeover",
      expected_version: 3,
      last_message_id: fixture.messageId,
      reviewed: true,
    });
    expect(await readCrmHandoffContext(merchantId, conversationId)).toBeNull();
    expect(
      await validateCrmReplyContext(merchantId, conversationId, context!.proof)
    ).toBe(false);
  });
  it("requires capability readiness and exports only post-activation business markers encrypted", async () => {
    await message("Old history");
    expect((await crmCapabilities(merchantId)).capabilities.crm_commands).toBe(
      true
    );
    await configure();
    const allowed = await message();
    await createMessage({
      conversationId,
      direction: "incoming",
      senderType: "customer",
      messageType: "text",
      content: "Unmarked authentication",
    });
    await collectCrmConversation(merchantId, conversationId);
    const events = await rows();
    expect(events).toHaveLength(2);
    expect(events.every((r: any) => isEncryptedSecret(r.payload))).toBe(true);
    const decoded = events.map((r: any) =>
      JSON.parse(decryptSecret(r.payload))
    );
    expect(decoded[0].data.message_id).toBe(`msg_${allowed!.id}`);
    await collectCrmConversation(merchantId, conversationId);
    expect(await rows()).toHaveLength(2);
  });
  it("retries the same semantic event with a new signed delivery and requires exact receipt", async () => {
    await configure();
    await message();
    await collectCrmConversation(merchantId, conversationId);
    transport.post.mockResolvedValueOnce({ status: 200, data: "login" });
    await runCrmOutboxBatch();
    expect((await rows())[0].status).toBe("pending");
    await q(
      "UPDATE byaan_crm_outbox SET available_at=UTC_TIMESTAMP() WHERE merchant_id=?",
      [merchantId]
    );
    await runCrmOutboxBatch();
    await runCrmOutboxBatch();
    expect(
      (await rows()).every(
        (r: any) => r.status === "delivered" && r.payload === null
      )
    ).toBe(true);
    const bodies = transport.post.mock.calls.map(c =>
      JSON.parse(c[1].toString())
    );
    expect(bodies[0].event_id).toBe(bodies[1].event_id);
    expect(bodies[0].delivery_id).not.toBe(bodies[1].delivery_id);
  });
  it("pausing or changing the signed binding prevents delivery of old queued contents", async () => {
    await configure();
    await message();
    await collectCrmConversation(merchantId, conversationId);
    await configure(false);
    await runCrmOutboxBatch();
    expect(transport.post).not.toHaveBeenCalled();
    expect(
      (await rows()).every(
        (r: any) => r.status === "retired" && r.payload === null
      )
    ).toBe(true);
    await configure();
    await message();
    await q(
      "UPDATE byaan_connections SET webhook_secret=? WHERE merchant_id=?",
      [encryptSecret("different-synthetic-crm-signing-material"), merchantId]
    );
    await expect(
      collectCrmConversation(merchantId, conversationId)
    ).rejects.toThrow("crm_binding_changed");
  });
  it("uses the existing ownership boundary, cancels followups and deduplicates commands", async () => {
    await configure();
    const m = await message();
    await collectCrmConversation(merchantId, conversationId);
    const f = await followup(m!.id);
    const input = {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId}`,
      action: "takeover",
      expected_version: 1,
      last_message_id: m!.id,
      reviewed: true,
    };
    const result = await executeCrmCommand(merchantId, input);
    expect(result.owner).toBe("human");
    expect(result.ownership_version).toBe(2);
    expect(await executeCrmCommand(merchantId, input)).toEqual(result);
    expect(
      (await q("SELECT cancelled_at FROM sales_followups WHERE id=?", [f]))[0]
        .cancelled_at
    ).not.toBeNull();
    await expect(
      executeCrmCommand(merchantId, { ...input, action: "resume" })
    ).rejects.toThrow("crm_command_conflict");
    await message("A newer reply");
    await expect(
      executeCrmCommand(merchantId, {
        ...input,
        command_id: randomUUID(),
        action: "resume",
        expected_version: 2,
      })
    ).rejects.toThrow("crm_command_stale");
    const c = (
      await q("SELECT * FROM conversations WHERE id=?", [conversationId])
    )[0];
    expect(c.human_takeover).toBe(1);
  });
  it("never accepts a different merchant conversation or a changed command binding", async () => {
    await configure();
    const m = await message();
    await collectCrmConversation(merchantId, conversationId);
    const input = {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId + 9999}`,
      action: "takeover",
      expected_version: 1,
      last_message_id: m!.id,
      reviewed: true,
    };
    await expect(executeCrmCommand(merchantId, input)).rejects.toThrow(
      "crm_command_stale"
    );
    await expect(
      executeCrmCommand(merchantId, { ...input, binding_version: randomUUID() })
    ).rejects.toThrow("crm_binding_changed");
  });
  it("erases queued text before publishing a durable deletion receipt", async () => {
    await configure();
    await message();
    await collectCrmConversation(merchantId, conversationId);
    await q("DELETE FROM messages WHERE conversationId=?", [conversationId]);
    await q("DELETE FROM conversations WHERE id=?", [conversationId]);
    await runCrmOutboxBatch();
    const events = await rows();
    expect(events).toHaveLength(3);
    expect(
      events
        .slice(0, 2)
        .every((r: any) => r.payload === null && r.status === "retired")
    ).toBe(true);
    expect(events[2].status).toBe("delivered");
  });
  it("rejects an obsolete enable arriving after a newer disable and replays the same configuration once", async () => {
    const config = {
      enabled: true,
      binding_version: binding,
      contract: "sari-crm/1",
      configuration_id: randomUUID(),
      expected_revision: 0,
    };
    const first = await configureCrmBridge(merchantId, config);
    expect(await configureCrmBridge(merchantId, config)).toEqual(first);
    await configure(false);
    await expect(
      configureCrmBridge(merchantId, {
        ...config,
        configuration_id: randomUUID(),
      })
    ).rejects.toThrow("crm_configuration_changed");
    expect(
      (
        await q(
          "SELECT enabled,revision FROM byaan_crm_bridges WHERE merchant_id=?",
          [merchantId]
        )
      )[0]
    ).toMatchObject({ enabled: 0, revision: 2 });
  });
  it("cancels only the reviewed pending followup and exports its cancellation without a message send", async () => {
    await configure();
    const m = await message();
    const f = await followup(m!.id);
    await collectCrmConversation(merchantId, conversationId);
    const result = await executeCrmCommand(merchantId, {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId}`,
      action: "cancel_followup",
      expected_version: 1,
      last_message_id: m!.id,
      followup_id: f,
      reviewed: true,
    });
    expect(result.owner).toBe("sari");
    await collectCrmConversation(merchantId, conversationId);
    const events = (await rows()).map((r: any) =>
      JSON.parse(decryptSecret(r.payload))
    );
    expect(
      events.some(
        (e: any) =>
          e.type === "followup.changed" && e.data.state === "cancelled"
      )
    ).toBe(true);
    expect(transport.post).not.toHaveBeenCalled();
    expect(
      (
        await q(
          "SELECT COUNT(*) AS count FROM messages WHERE conversationId=?",
          [conversationId]
        )
      )[0].count
    ).toBe(1);
  });
  it("requires a fresh exact Byaan authorization and fails closed on optout, stale receipt or disconnection", async () => {
    await configure();
    const m = await message();
    const f = await followup(m!.id);
    const exact = vi.fn(async (request: any) => ({
      status: 200,
      data: { ...JSON.parse(request.body.toString()), allowed: true },
    }));
    expect(await authorizeCrmFollowup(merchantId, f, exact)).toBe(true);
    expect(
      await authorizeCrmFollowup(merchantId, f, async request => ({
        status: 200,
        data: { ...JSON.parse(request.body.toString()), allowed: false },
      }))
    ).toBe(false);
    expect(
      await authorizeCrmFollowup(merchantId, f, async () => ({
        status: 200,
        data: { allowed: true },
      }))
    ).toBe(false);
    expect(
      await authorizeCrmFollowup(merchantId, f, async () => {
        throw Error("offline");
      })
    ).toBe(false);
    expect(
      await authorizeCrmFollowup(merchantId, f, async () => {
        throw Object.assign(Error("dependency unavailable"), {
          code: "ER_NO_SUCH_TABLE",
        });
      })
    ).toBe(false);
    await q("UPDATE byaan_connections SET is_active=0 WHERE merchant_id=?", [
      merchantId,
    ]);
    expect(await authorizeCrmFollowup(merchantId, f, exact)).toBe(false);
  });
  it("serializes competing worker claims and resumes only against the current source message", async () => {
    await configure();
    const m = await message();
    await collectCrmConversation(merchantId, conversationId);
    await Promise.all(Array.from({length:4}, () => runCrmOutboxBatch()));
    await runCrmOutboxBatch();
    const ids = transport.post.mock.calls.map(
      call => JSON.parse(call[1].toString()).event_id
    );
    expect(new Set(ids).size).toBe(ids.length);
    const input = {
      command_id: randomUUID(),
      binding_version: binding,
      conversation_id: `conv_${conversationId}`,
      action: "takeover",
      expected_version: 1,
      last_message_id: m!.id,
      reviewed: true,
    };
    await executeCrmCommand(merchantId, input);
    expect(
      (
        await executeCrmCommand(merchantId, {
          ...input,
          command_id: randomUUID(),
          action: "resume",
          expected_version: 2,
        })
      ).owner
    ).toBe("sari");
  });
  it("resumes a prolonged event transport outage without creating a new semantic event", async () => {
    await configure();
    await message();
    await collectCrmConversation(merchantId, conversationId);
    const before = await rows();
    await q(
      "UPDATE byaan_crm_outbox SET attempts=12,available_at=UTC_TIMESTAMP() WHERE merchant_id=?",
      [merchantId]
    );
    await runCrmOutboxBatch();
    await runCrmOutboxBatch();
    expect((await rows()).every((row: any) => row.status === "delivered")).toBe(
      true
    );
    expect(
      transport.post.mock.calls.map(
        call => JSON.parse(call[1].toString()).event_id
      )
    ).toEqual(before.map((row: any) => row.event_id));
  });
  it("leaves pre-activation followups to their existing native policy", async () => {
    const old = await message();
    const pending = await followup(old!.id);
    await configure();
    const deliver = vi.fn();
    expect(await authorizeCrmFollowup(merchantId, pending, deliver)).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
  });
  it("does not replay a configuration receipt across signing-secret rotation", async () => {
    const input = {
      enabled: true,
      binding_version: binding,
      contract: "sari-crm/1",
      configuration_id: randomUUID(),
      expected_revision: 0,
    };
    await configureCrmBridge(merchantId, input);
    await q(
      "UPDATE byaan_connections SET webhook_secret=? WHERE merchant_id=?",
      [encryptSecret("rotated-synthetic-crm-signing-material"), merchantId]
    );
    await expect(configureCrmBridge(merchantId, input)).rejects.toThrow(
      "crm_configuration_conflict"
    );
  });
});
