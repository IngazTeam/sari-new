import {
  beforeEach,
  afterEach,
  afterAll,
  describe,
  it,
  expect,
  vi,
} from "vitest";
import { getPool, closeDb } from "../db/connection";
import {
  createDisposableMerchant,
  cleanupDisposableMerchants,
} from "../tests/helpers/disposable-merchant";
import { updateSalesSectorSettings } from "./sales-sector-settings";
import {
  latestMarketBrief,
  runMerchantMarketBrief,
  decideMarketBrief,
  draftApprovedBriefCampaign,
  canSendMarketBrief,
  reviewQuotedMarketBrief,
} from "./daily-market-brief";
import { randomUUID } from "node:crypto";
import { enqueueInbound, assertInboundOwned } from "../messaging/inbound-jobs";
import { withInboundExecution } from "../messaging/inbound-context";
import { researchPublicMarket } from "./market-research";
import { sendMerchantWhatsApp } from "../channels/whatsapp/service";
vi.mock("./market-research", async original => ({
  ...(await original<typeof import("./market-research")>()),
  researchPublicMarket: vi.fn(),
}));
vi.mock("../channels/whatsapp/service", () => ({
  sendMerchantWhatsApp: vi.fn(),
}));
vi.mock("./smart-escalation", () => ({
  getEscalationChain: async () => [{ phone: "966500000011" }],
}));
describe.skipIf(!process.env.DATABASE_URL)(
  "merchant daily market research",
  () => {
    let owner: Awaited<ReturnType<typeof createDisposableMerchant>>,
      other: typeof owner;
    beforeEach(async () => {
      vi.stubEnv("SARI_GEMINI_RESEARCH_MODEL", "gemini-fixture");
      vi.clearAllMocks();
      owner = await createDisposableMerchant("market-research");
      other = await createDisposableMerchant("other-market");
      await updateSalesSectorSettings({
        merchantId: owner.merchantId,
        actorUserId: owner.userId,
        expectedRevision: 0,
        playbookId: "general",
        detail: {
          activity: "زيت الزيتون",
          question: "ما الكمية؟",
          market: { city: "جدة", country: "السعودية" },
        },
      });
      vi.mocked(sendMerchantWhatsApp).mockResolvedValue({
        accepted: true,
        duplicate: false,
        status: "sent",
        providerMessageId: "fake-receipt",
      });
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await cleanupDisposableMerchants([owner.userId, other.userId]);
    });
    afterAll(closeDb);
    it("researches once per local day, retains sources, scopes the decision and records a single escalation notice", async () => {
      vi.mocked(researchPublicMarket).mockResolvedValue([
        {
          statement: "سوق تجريبي للزيت.",
          sources: [
            { title: "موقع تجريبي", url: "https://example.test/market" },
          ],
        },
      ]);
      await Promise.all([
        runMerchantMarketBrief(owner.merchantId, "Asia/Riyadh"),
        runMerchantMarketBrief(owner.merchantId, "Asia/Riyadh"),
      ]);
      await runMerchantMarketBrief(owner.merchantId, "Asia/Riyadh");
      expect(researchPublicMarket).toHaveBeenCalledTimes(1);
      const row = await latestMarketBrief(owner.merchantId);
      expect(row?.findings[0].sources).toHaveLength(1);
      expect(row?.state).toBe("ready");
      expect(await latestMarketBrief(other.merchantId)).toBeNull();
      await expect(
        decideMarketBrief(other.merchantId, other.userId, row!.id, "approved")
      ).rejects.toThrow();
      expect(
        await decideMarketBrief(
          owner.merchantId,
          owner.userId,
          row!.id,
          "approved"
        )
      ).toEqual({ decision: "approved" });
      await expect(
        decideMarketBrief(owner.merchantId, owner.userId, row!.id, "dismissed")
      ).rejects.toThrow();
      const sent = vi
        .mocked(sendMerchantWhatsApp)
        .mock.calls.map(([req]) => req);
      expect(sent.length).toBeGreaterThan(0);
      expect(new Set(sent.map(req => req.idempotencyKey)).size).toBe(1);
      expect(await canSendMarketBrief(sent[0])).toBe(false);
      const [stored] = await (await getPool())!.execute<any[]>(
        "SELECT notification_receipt, decided_by FROM sales_market_briefs WHERE merchant_id=?",
        [owner.merchantId]
      );
      expect(stored[0]).toMatchObject({
        notification_receipt: "fake-receipt",
        decided_by: owner.userId,
      });
      const copy = {
        measureOffer: true,
        name: "Reviewed offer",
        message: "Offer details confirmed by merchant",
      };
      await expect(
        draftApprovedBriefCampaign(other.merchantId, row!.id, copy)
      ).rejects.toThrow();
      const [first, retry] = await Promise.all(
        [1, 2].map(() =>
          draftApprovedBriefCampaign(owner.merchantId, row!.id, copy)
        )
      );
      expect(retry).toBe(first);
      await expect(draftApprovedBriefCampaign(owner.merchantId,row!.id,{...copy,measureOffer:false})).rejects.toThrow();
      await expect(
        draftApprovedBriefCampaign(owner.merchantId, row!.id, {
          ...copy,
          message: "Different",
        })
      ).rejects.toThrow();
      const [draft] = await (await getPool())!.execute<any[]>(
        "SELECT status,message,sentCount,market_measurement FROM campaigns WHERE merchantId=? AND id=?",
        [owner.merchantId, first]
      );
      expect(draft[0]).toMatchObject({
        status: "draft",
        message: copy.message,
        sentCount: 0,
        market_measurement: 1,
      });
      expect((await latestMarketBrief(owner.merchantId))?.campaignId).toBe(
        first
      );
    });
    it("does not recommend an offer or notify the merchant without grounded sources", async () => {
      vi.mocked(researchPublicMarket).mockResolvedValue([]);
      await runMerchantMarketBrief(owner.merchantId, "Asia/Riyadh");
      expect((await latestMarketBrief(owner.merchantId))?.state).toBe(
        "no_sources"
      );
      expect(sendMerchantWhatsApp).not.toHaveBeenCalled();
    });
    it("accepts a quoted edit and subsequent approval only from the original recipient and invalidates the previous dashboard view", async () => {
      const merchant = owner.merchantId,
        account = randomUUID(),
        phone = "966500000011",
        pool = (await getPool())!;
      const exec = async (sql: string, args: any[]) =>
        (await pool.execute<any>(sql, args))[0];
      await exec("UPDATE merchants SET emergency_phone=? WHERE id=?", [
        phone,
        merchant,
      ]);
      const instanceId = (
        await exec(
          "INSERT INTO whatsapp_instances(merchant_id,instance_id,token,status,provider,is_primary) VALUES(?,?,'fixture','active','green_api',1)",
          [merchant, account]
        )
      ).insertId;
      vi.mocked(researchPublicMarket).mockResolvedValue([
        {
          statement: "سوق محلي",
          sources: [{ title: "مصدر", url: "https://example.test/day" }],
        },
      ]);
      await runMerchantMarketBrief(merchant, "Asia/Riyadh");
      const row = (await latestMarketBrief(merchant))!,
        quote = "fake-receipt";
      const outbound = vi.mocked(sendMerchantWhatsApp).mock.calls[0][0];
      await exec(
        "INSERT INTO whatsapp_message_deliveries(merchant_id,instance_id,provider,idempotency_key,direction,status,provider_message_id,request_json) VALUES(?,?,'green_api',?,'outgoing','sent',?,?)",
        [
          merchant,
          instanceId,
          outbound.idempotencyKey,
          quote,
          JSON.stringify(outbound),
        ]
      );
      async function respond(text: string, sender = phone) {
        const queued = await enqueueInbound({
          source: "webhook",
          expectedMerchantId: merchant,
          payload: {
            typeWebhook: "incomingMessageReceived",
            instanceData: { idInstance: account },
            idMessage: randomUUID(),
            timestamp: Math.floor(Date.now() / 1000),
            senderData: { sender: sender + "@c.us", chatId: sender + "@c.us" },
            messageData: {
              typeMessage: "quotedMessage",
              extendedTextMessageData: { text, stanzaId: quote },
              quotedMessage: { stanzaId: quote },
            },
          },
        });
        const token = randomUUID();
        await exec(
          "UPDATE whatsapp_inbound_jobs SET status='running',lease_token=?,lease_until=UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE WHERE id=?",
          [token, queued.id]
        );
        const [job] = await exec(
          "SELECT event_key,partition_key FROM whatsapp_inbound_jobs WHERE id=?",
          [queued.id]
        );
        return withInboundExecution(
          {
            id: queued.id,
            merchantId: merchant,
            instanceId,
            token,
            eventKey: job.event_key,
            partitionKey: job.partition_key,
            sendOrdinal: 0,
            assertOwned: () =>
              assertInboundOwned({ id: queued.id, lease_token: token }),
          },
          () => reviewQuotedMarketBrief(merchant, text, quote)
        );
      }
      await expect(respond("اعتمد", "966500000012")).rejects.toThrow();
      expect(await respond("عدل اعرض الاستلام من الفرع")).toContain("حفظت");
      const edited = await latestMarketBrief(merchant);
      expect(edited).toMatchObject({
        recommendation: "اعرض الاستلام من الفرع",
        decision: "proposed",
      });
      await expect(
        decideMarketBrief(
          merchant,
          owner.userId,
          row.id,
          "approved",
          row.revision
        )
      ).rejects.toThrow();
      expect(await respond("اعتمد")).toContain("سُجّل");
      expect((await latestMarketBrief(merchant))?.decision).toBe("approved");
      expect(vi.mocked(sendMerchantWhatsApp)).toHaveBeenCalledTimes(1);
    });
  }
);
