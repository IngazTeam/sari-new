import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const fixturePath = fs.realpathSync(process.env.CRM_PILOT_FIXTURE!);
assert.ok(
  fixturePath.startsWith(
    fs.realpathSync(path.resolve(root, "../byaan-v2/storage/app/crm-pilot")) +
      path.sep
  )
);
const file = path.join(path.dirname(fixturePath), "private-sari-bridge.json");
const record = JSON.parse(fs.readFileSync(file, "utf8"));
const mode = process.argv.at(-1);
const envFile = path.join(
  path.dirname(fixturePath),
  "private-sari-bridge-env.json"
);
if (mode === "serve")
  Object.assign(process.env, JSON.parse(fs.readFileSync(envFile, "utf8")));
assert.equal(process.env.NODE_ENV, "test");
const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.port, "33423");
assert.equal(url.pathname, "/sari_crm_bridge_test");
assert.ok(record.expires > Date.now() / 1000 && !record.restored);
assert.equal(record.port, 8142);
const { getPool, closeDb } = await import("../../server/db/connection");
const { createDisposableMerchant, cleanupDisposableMerchants } =
  await import("../../server/tests/helpers/disposable-merchant");
const { encryptSecret } = await import("../../server/security/secrets");
const { createMessage } = await import("../../server/db");
const bridge = await import("../../server/integrations/byaan-crm-bridge");
const query = async (sql: string, args: any[] = []) =>
  (await (await getPool())!.execute<any>(sql, args))[0];
if (mode === "prepare") {
  for (const [label, row] of Object.entries(record.tenants) as [
    string,
    any,
  ][]) {
    const fixture = await createDisposableMerchant("crm-pilot-" + label);
    Object.assign(row, fixture);
    await query(
      "INSERT INTO byaan_connections (merchant_id,tenant_domain,api_base_url,webhook_secret,is_active,sync_status,verified_at) VALUES (?,?,?,?,1,'active',UTC_TIMESTAMP())",
      [
        row.merchantId,
        row.domain,
        `https://${row.domain}/api/sari`,
        encryptSecret(row.secret),
      ]
    );
    const conversation = await query(
      "INSERT INTO conversations (merchantId,customerPhone,customerName,status) VALUES (?,?,?,'active')",
      [row.merchantId, row.phone.replace(/\D/g, ""), row.name]
    );
    row.conversationId = conversation.insertId;
    row.instanceId = (await query("INSERT INTO whatsapp_instances (merchant_id,instance_id,token,provider,status,is_primary,api_url) VALUES (?,?,'synthetic-local-token','mock','active',1,'https://api.green-api.com')",[row.merchantId,`crm-pilot-${row.merchantId}`])).insertId;
    await createMessage({
      conversationId: row.conversationId,
      direction: "incoming",
      senderType: "customer",
      messageType: "text",
      content: "Old history must not be imported",
    });
    fs.writeFileSync(file, JSON.stringify(record));
  }
  fs.writeFileSync(
    envFile,
    JSON.stringify({
      DATABASE_URL: process.env.DATABASE_URL,
      NODE_ENV: "test",
      FIELD_ENCRYPTION_KEY: process.env.FIELD_ENCRYPTION_KEY,
      BYAAN_PLATFORM_KEY: record.platform_key,
    })
  );
  await closeDb();
  process.stdout.write("Prepared two isolated source merchants.\n");
} else if (mode === "cleanup") {
  for (const row of Object.values(record.tenants) as any[])
    await query("DELETE FROM byaan_crm_streams WHERE merchant_id=?", [
      row.merchantId,
    ]);
  await cleanupDisposableMerchants(
    (Object.values(record.tenants) as any[]).map(row => row.userId)
  );
  await closeDb();
  fs.rmSync(envFile, { force: true });
  process.stdout.write("Removed only disposable source merchants.\n");
} else if (mode === "serve") {
  const express = (await import("express")).default;
  const app = express();
  app.use((req, res, next) => {
    if (
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress || ""
      ) ||
      record.expires < Date.now() / 1000
    )
      return void res.sendStatus(403);
    next();
  });
  app.use(
    express.json({
      limit: "64kb",
      verify: (req: any, _res, buffer) => {
        req.rawBody = Buffer.from(buffer);
      },
    })
  );
  const { sariPlatformRouter } = await import("../../server/api/rest");
  app.use("/api/v1/platform", sariPlatformRouter);
  const deliver: import("../../server/integrations/byaan-crm-bridge").CrmBridgeTransport =
    async request => {
      const target = new URL(request.url);
      assert.ok(
        (Object.values(record.tenants) as any[]).some(
          row => row.domain === target.hostname
        )
      );
      assert.ok(
        [
          "/api/sari/crm/events",
          "/api/sari/crm/followup-check",
          "/api/sari/crm/context",
          "/api/sari/crm/reply-check",
        ].includes(target.pathname)
      );
      return await new Promise((resolve, reject) => {
        const call = http.request(
          {
            hostname: "127.0.0.1",
            port: 8129,
            path: target.pathname,
            method: "POST",
            headers: {
              ...request.headers,
              Host: target.hostname,
              "Content-Length": request.body.byteLength,
            },
            timeout: 60000,
          },
          response => {
            const chunks: Buffer[] = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("end", () => {
              try {
                assert.equal(response.headers["x-crm-pilot"], "byaan_v2_test");
                resolve({
                  status: response.statusCode!,
                  data: JSON.parse(Buffer.concat(chunks).toString()),
                });
              } catch (error) {
                reject(error);
              }
            });
          }
        );
        call.on("error", reject);
        call.on("timeout", () => call.destroy(Error("local_timeout")));
        call.end(request.body);
      });
    };
  app.get("/__crm/health", (_req, res) => res.send("crm-sari-local"));
  app.post("/__crm/control", async (req, res) => {
    if (req.header("X-CRM-Local-Token") !== record.token)
      return void res.sendStatus(403);
    try {
      const row = record.tenants[req.body.label];
      if (!row) throw Error("local_label");
      if (req.body.action === "seed") {
        const message = await createMessage({
          conversationId: row.conversationId,
          direction: "incoming",
          senderType: "customer",
          messageType: "text",
          content:
            "أريد تفاصيل الدورة، وتواصل معي غدًا. <script>window.crmBridgeInjected=true</script>",
          crmPurpose: "sales",
        });
        row.messageId = message!.id;
        row.followupId = (
          await query(
            "INSERT INTO sales_followups (merchant_id,conversation_id,customer_phone,follow_up_type,scheduled_at,message_text,anchor_message_id) VALUES (?,?,?,'customer_requested',TIMESTAMPADD(DAY,1,UTC_TIMESTAMP()),'Requested follow-up',?)",
            [
              row.merchantId,
              row.conversationId,
              row.phone.replace(/\D/g, ""),
              row.messageId,
            ]
          )
        ).insertId;
        // Byaan may have recorded the other tenant's purchase since this process started.
        const latestRecord = JSON.parse(fs.readFileSync(file, 'utf8'));
        Object.assign(latestRecord.tenants[req.body.label], {messageId:row.messageId,followupId:row.followupId});
        fs.writeFileSync(file, JSON.stringify(latestRecord));
      } else if (req.body.action === "check") {
        const allowed = await bridge.authorizeCrmFollowup(
          row.merchantId,
          row.followupId,
          deliver
        );
        if (allowed)
          await bridge.authorizeCrmFollowup(
            row.merchantId,
            row.followupId,
            deliver,
            "rejected"
          );
        return void res.json({ allowed });
      } else if (req.body.action === "reply") {
        await (await import('../../server/integrations/byaan-crm-reply')).runCrmReplyBatch(deliver);
        for(let i=0;i<3;i++)await bridge.runCrmOutboxBatch(deliver);
        const replies=await query('SELECT status,projected_message_id FROM byaan_crm_replies WHERE merchant_id=?',[row.merchantId]);
        const deliveries=await query("SELECT status,provider FROM whatsapp_message_deliveries WHERE merchant_id=? AND idempotency_key LIKE 'crm_reply:%'",[row.merchantId]);
        return void res.json({replies,deliveries});
      } else if (req.body.action === "pump") {
        for (let i = 0; i < 8; i++) await bridge.runCrmOutboxBatch(deliver);
      } else if (req.body.action === "context") {
        const values = await query(
          "SELECT agent_history,handoff_version FROM conversations WHERE merchantId=? AND id=?",
          [row.merchantId, row.conversationId]
        );
        const history =
          typeof values[0].agent_history === "string"
            ? JSON.parse(values[0].agent_history)
            : values[0].agent_history;
        const reference = history.byaanCrmContext;
        const context = await bridge.fetchCrmHandoffContext(
          row.merchantId,
          row.conversationId,
          reference.reference,
          reference.binding_version,
          values[0].handoff_version + 1,
          deliver
        );
        return void res.json({
          goal: context.goal,
          goal_key: context.goalKey,
          current: Date.parse(context.proof.valid_until) > Date.now(),
        });
      } else if (req.body.action === "status") {
        const queue = await query(
          "SELECT status,COUNT(*) count FROM byaan_crm_outbox WHERE merchant_id=? GROUP BY status",
          [row.merchantId]
        );
        const owners = await query(
          "SELECT human_takeover,handoff_version FROM conversations WHERE merchantId=? AND id=?",
          [row.merchantId, row.conversationId]
        );
        const purchaseFacts = await bridge.readCrmPurchaseFacts(row.merchantId,row.conversationId,0);
        return void res.json({ queue, owner: owners[0], purchaseFacts });
      } else if (req.body.action === "stop") {
        res.json({ stopped: true });
        server.close();
        await closeDb();
        setTimeout(() => process.exit(0), 50);
        return;
      } else throw Error("local_action");
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: "isolated_bridge_check_failed" });
    }
  });
  const server = app.listen(8142, "127.0.0.1", () =>
    process.stdout.write("Isolated Sari bridge listening on 8142.\n")
  );
} else throw Error("local_mode");
