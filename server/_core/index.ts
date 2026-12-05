// Load .env FIRST — this module must be imported before anything else
// so esbuild places it at the top of the bundle
import "./loadEnv";
import { authorizeKnowledgeUpload, KnowledgeUploadAccessError } from '../knowledge/upload-access';
import { knowledgeDocumentRequest } from '../../shared/knowledge-document';
import express from "express";
import compression from "compression";
import cookieParser from "cookie-parser";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic } from "./serve-static";
import webhookRoutes from "../webhooks/routes";
import authRoutes from "../auth-routes";
import { initializeSallaCronJobs } from "../jobs/salla-sync";
import { startOrderTrackingJob } from "../jobs/order-tracking";
import { startOccasionCampaignsJob } from "../jobs/occasion-campaigns";
import { startReviewRequestJob } from "../jobs/review-request";
import { startScheduledCampaignsJob } from "../jobs/scheduled-campaigns";
import { startScheduledMessagesJob } from "../jobs/scheduled-messages";
import { startUsageAlertsCron } from "../jobs/usage-alerts";
import { startSubscriptionExpiryCron } from "../jobs/subscription-expiry-alerts";
import { startAllPolling } from "../polling";
import { startCronJobs } from "../cronJobs";
import { startAllSheetsCronJobs } from "../sheetsCronJobs";
import { initWeeklyReportCron } from "../weeklyReportCron";
import { startSubscriptionJobs } from "../cron/subscription-jobs";
import { startEscalationCascadeJob } from "../jobs/escalation-cascade";
import { startCoachingTriggerJob } from "../jobs/coaching-trigger";
import { startTakeoverExpiryJob } from "../jobs/takeover-expiry";
import { startFollowUpJob } from "../jobs/followup-reminders";
import { startSupervisorRecoveryJob } from "../jobs/supervisor-cron";
import cron from "node-cron";
import { authLimiter, webhookLimiter, apiLimiter } from "./rateLimiter";
import { reserveApiRateLimit } from "../api/distributed-rate-limit";
import { validateEnv } from "./validateEnv";
import { applySecurityMiddleware, securityLogger } from "./security";
import { logError } from "./logger";
import { installProductionConsoleRedaction } from "../security/log-redaction";
import { startByaanOutboxWorker } from "../integrations/byaan-outbox";
import { startCrmOutboxWorker } from '../integrations/byaan-crm-bridge';
import { startZidOrderNotificationWorker } from "../integrations/zid-order-notification-outbox";
import { startSallaWebhookReceiptWorker } from "../integrations/salla-webhook-receipts";
import { startSallaCreationEffectsWorker } from "../integrations/salla-creation-effects";
import { startCalendlyWebhookReceiptWorker } from "../integrations/calendly-webhook-receipts";
import { startWooCommerceWebhookReceiptWorker } from "../integrations/woocommerce-webhook-receipts";
import { startCampaignDeliveryWorker } from "../automation/campaign-delivery-outbox";
import { startOrderStatusNotificationWorker } from "../orders/order-status-notification-outbox";
import publicSupportRouter from "../public-support";
import zahyPiConnectorRouter from "../integrations/zahypi-connector/routes";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function assertApplicationReady(): Promise<void> {
  const { getPool } = await import('../db');
  const pool = await getPool();
  if (!pool) throw new Error('DB not connected');
  await pool.query('SELECT 1');

  const { validateDatabaseSchema } = await import('../cron/schema-validator');
  const schema = await validateDatabaseSchema({ log: false });
  if (!schema.allCritical) throw new Error('DB schema is outdated');
}

async function startServer() {
  installProductionConsoleRedaction();

  // Validate environment variables first
  validateEnv();

  const app = express();

  // Trust first proxy (Nginx on Forge) — required for correct client IP in rate limiter
  app.set('trust proxy', 1);

  const server = createServer(app);

  // Apply security middleware (Helmet, CORS, request ID)
  applySecurityMiddleware(app);

  // The connector signature covers the exact request bytes. Mount these raw
  // parsers before every generic JSON parser and expose the protocol alias.
  app.use('/zahypi', zahyPiConnectorRouter);
  app.use('/api/zahypi', zahyPiConnectorRouter);

  // Voice transcription accepts up to 24 MB of base64 data. Keep a small margin
  // for the JSON envelope, while preventing the former 50 MB allocation on every route.
  const retainSignedRawBody = (req: any, _res: any, buffer: Buffer) => {
    // Signature verification must use the exact octets sent by the provider,
    // never JSON.stringify(req.body). Retain raw bytes only for signed ingress.
    req.rawBody = Buffer.from(buffer);
  };
  // Reject abusive sources before allocating/parsing up to 2 MB per delivery.
  app.use('/api/webhooks', webhookLimiter, express.json({ limit: '2mb', verify: retainSignedRawBody }));
  app.use('/api/v1/platform', express.json({ limit: '2mb', verify: retainSignedRawBody }));
  // Public integration APIs never need the 26 MB voice-transcription envelope.
  // Platform requests are already parsed above with raw-byte retention; the
  // generic parser skips populated bodies while covering merchant-key routes.
  app.use('/api/v1', express.json({ limit: '2mb' }));
  // Parse public-support requests under a tight route-specific cap. The later
  // global parser skips an already parsed body, so this endpoint never receives
  // the 26 MB allowance required by voice transcription.
  app.use('/api/public', express.json({ limit: '32kb' }));
  app.use(express.json({ limit: "26mb" }));
  app.use(express.urlencoded({ limit: "1mb", extended: true }));
  // Body-aware security checks must run after parsers.
  app.use(securityLogger);
  // Parse cookies
  app.use(cookieParser());

  // Gzip compression for API responses (60-80% size reduction)
  app.use(compression());

  // Request timeout middleware — prevents hung requests from exhausting resources
  // tRPC mutations (AI analysis, website crawling) get 120s; everything else gets 30s
  app.use((req, res, next) => {
    if (req.path === '/health' || req.path === '/ready') return next();
    // tRPC mutation calls can be heavy (AI pipeline, crawling 50 pages, embeddings)
    const isHeavyRequest = req.method === 'POST' && req.path.startsWith('/api/trpc');
    const timeout = isHeavyRequest ? 120000 : 30000;
    req.setTimeout(timeout);
    res.setTimeout(timeout, () => {
      if (!res.headersSent) {
        res.status(408).json({ error: 'Request Timeout', errorAr: 'انتهت مهلة الطلب', code: 'TIMEOUT' });
      }
    });
    next();
  });

  // Public liveness intentionally exposes no memory, AI, or merchant metrics.
  app.get('/health', (_req, res) => {
    res.json({ status: 'healthy' });
  });

  app.get('/ready', async (_req, res) => {
    try {
      await assertApplicationReady();
      res.json({
        status: 'ready',
        checks: {
          database: 'connected',
          schema: 'current',
        },
      });
    } catch (error) {
      res.status(503).json({
        status: 'not_ready',
        checks: {
          database: 'unavailable_or_schema_outdated',
          schema: 'not_ready',
        },
      });
    }
  });

  // Public service status and support intake. The support POST has its own
  // long-window limiter in addition to strict input and origin validation.
  app.use('/api/public', publicSupportRouter);

  // Auth endpoints (rate limited: 5 attempts per 15 minutes)
  app.use("/api/auth", authLimiter, authRoutes);

  // Webhook endpoints were rate-limited before their dedicated body parser.
  app.use("/api/webhooks", webhookRoutes);

  // REST API v1 — External service integration (API key auth)
  try {
    const { sariApiRouter, sariPlatformRouter } = await import('../api/rest');
    // ⚠️ CRITICAL: /platform MUST be mounted BEFORE /api/v1
    // Otherwise Express matches /api/v1 first → authMiddleware rejects platform keys
    app.use("/api/v1/platform", sariPlatformRouter);
    app.use("/api/v1", sariApiRouter);
    console.log('[Core] ✅ REST API v1 mounted at /api/v1');
    console.log('[Core] ✅ Platform API mounted at /api/v1/platform');
  } catch (e) {
    console.warn('[Core] REST API v1 failed to mount:', e);
  }

  // Sitemap routes
  app.get('/sitemap.xml', async (req, res) => {
    try {
      const { generateSitemapIndex } = await import('../sitemap-generator');
      const sitemap = await generateSitemapIndex();
      res.header('Content-Type', 'application/xml');
      res.send(sitemap);
    } catch (error) {
      console.error('Error generating sitemap index:', error);
      res.status(500).send('Error generating sitemap');
    }
  });

  app.get('/sitemap-pages.xml', async (req, res) => {
    try {
      const { generatePagesSitemap } = await import('../sitemap-generator');
      const sitemap = await generatePagesSitemap();
      res.header('Content-Type', 'application/xml');
      res.send(sitemap);
    } catch (error) {
      console.error('Error generating pages sitemap:', error);
      res.status(500).send('Error generating sitemap');
    }
  });

  app.get('/sitemap-blog.xml', async (req, res) => {
    try {
      const { generateBlogSitemap } = await import('../sitemap-generator');
      const sitemap = await generateBlogSitemap();
      res.header('Content-Type', 'application/xml');
      res.send(sitemap);
    } catch (error) {
      console.error('Error generating blog sitemap:', error);
      res.status(500).send('Error generating sitemap');
    }
  });

  app.get('/sitemap-products.xml', async (req, res) => {
    try {
      const { generateProductsSitemap } = await import('../sitemap-generator');
      const sitemap = await generateProductsSitemap();
      res.header('Content-Type', 'application/xml');
      res.send(sitemap);
    } catch (error) {
      console.error('Error generating products sitemap:', error);
      res.status(500).send('Error generating sitemap');
    }
  });

  // robots.txt is served from client/public/robots.txt via static files

  // ── Knowledge Docs Upload Endpoint ─────────────────────────
  // Uses multer for multipart file parsing (tRPC doesn't support FormData)
  const multer = (await import('multer')).default;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 5 * 1024 * 1024,
      files: 1,
      fields: 4,
      parts: 5,
      fieldSize: 8 * 1024,
      headerPairs: 50,
    },
    fileFilter: (_req: any, file: any, cb: any) => {
      const allowedMimes = [
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ];
      if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error('نوع الملف غير مدعوم. يرجى رفع ملف PDF أو Word أو Excel فقط.'));
      }
    },
  });

  app.post('/api/knowledge-docs/upload', apiLimiter, async (req: any, res: any, next: any) => {
    try {
      // Authenticate and reserve the tenant budget before multer allocates any
      // attacker-controlled file buffer.
      const { resolveUser } = await import('./auth');
      const user = await resolveUser(req);
      if (!user) return res.status(401).json({ error: 'غير مصرح' });

      const merchant = await authorizeKnowledgeUpload(user.id, req.headers['x-merchant-id']);
      if (!knowledgeDocumentRequest.safeParse({ requestId: req.headers['x-knowledge-request-id'] }).success) return res.status(400).json({ error: 'حدّث الصفحة لبدء رفع موثق برقم طلب.' });

      const decision = await reserveApiRateLimit({
        namespace: 'merchant_knowledge_upload',
        identity: String(merchant.id),
        maxRequests: 5,
        windowMs: 60 * 60 * 1_000,
      });
      if (!decision.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1_000))));
        return res.status(429).json({ error: 'تم بلوغ حد رفع مستندات المعرفة مؤقتًا. حاول لاحقًا.' });
      }
      req.uploadMerchant = merchant;
      next();
    } catch (error) {
      if (error instanceof KnowledgeUploadAccessError) return res.status(error.status).json({ error: error.message });
      return res.status(503).json({ error: 'تعذر التحقق من جاهزية الرفع حاليًا.' });
    }
  }, (req: any, res: any, next: any) => {
    // SEC-04 FIX: Wrap multer to catch file size / type errors and return JSON
    upload.single('file')(req, res, (err: any) => {
      if (err) {
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? 'حجم الملف أكبر من الحد المسموح (5 ميجابايت)'
          : err.message || 'خطأ في رفع الملف';
        return res.status(400).json({ error: message });
      }
      next();
    });
  }, async (req: any, res: any) => {
    try {
      if (!req.uploadMerchant) return res.status(503).json({ error: 'تعذر التحقق من جاهزية الرفع.' });
      if (!req.file) return res.status(400).json({ error: 'لم يتم رفع أي ملف' });
      const { extractKnowledgeDocument } = await import('../knowledge/document-extraction');
      const receipt = await extractKnowledgeDocument(req.uploadMerchant.id, req.headers['x-knowledge-request-id'], {
        file: { buffer: req.file.buffer, fileName: typeof req.body?.fileName === 'string' ? req.body.fileName : req.file.originalname, mimeType: req.file.mimetype },
      });
      return res.json({ receipt });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const status = code === 'BAD_REQUEST' ? 400 : code === 'CONFLICT' ? 409 : 503;
      return res.status(status).json({ error: status === 400 ? 'الملف أو رقم الطلب غير صالح.' : status === 409 ? 'توجد عملية معرفة جارية أو رقم طلب مستخدم لمحتوى آخر. راجع السجل.' : 'تعذر تأكيد النتيجة. تحقق من سجل الطلب قبل إعادة الرفع.' });
    }
  });
  // tRPC API (rate limited: 100 requests per minute)
  app.use(
    "/api/trpc",
    apiLimiter,
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );

  // 404 handler for API routes - ensures unmatched API routes return JSON, not HTML
  // This MUST come before serveStatic/setupVite
  app.use('/api', (req: any, res: any, next: any) => {
    // If headers already sent or this is an error handler call, skip
    if (res.headersSent) {
      return next();
    }

    // This is a 404 for unmatched API routes
    console.warn('🟡 [API 404]', req.method, req.path);
    res.setHeader('Content-Type', 'application/json');
    res.status(404).json({
      error: 'API endpoint not found',
      errorAr: 'نقطة النهاية غير موجودة',
      code: 'NOT_FOUND',
      path: req.originalUrl
    });
  });

  // Global error handler for API routes - ensures JSON responses instead of HTML
  app.use('/api', (err: any, req: any, res: any, next: any) => {
    const isInvalidJson = err?.type === 'entity.parse.failed'
      || (err instanceof SyntaxError && Number((err as SyntaxError & { status?: number }).status) === 400);
    const isPayloadTooLarge = err?.type === 'entity.too.large'
      || Number(err?.status || err?.statusCode) === 413;
    logError('API request failed', err, {
      requestId: req.headers?.['x-request-id'],
      method: req.method,
      path: req.path,
      status: isInvalidJson ? 400 : isPayloadTooLarge ? 413 : err?.status || err?.statusCode || 500,
    });

    // Always return JSON for API errors
    res.setHeader('Content-Type', 'application/json');

    if (isInvalidJson) {
      return res.status(400).json({
        error: 'Invalid JSON payload',
        errorAr: 'صيغة JSON غير صالحة',
        code: 'INVALID_JSON',
      });
    }

    if (isPayloadTooLarge) {
      return res.status(413).json({
        error: 'Request payload too large',
        errorAr: 'حجم الطلب أكبر من الحد المسموح',
        code: 'PAYLOAD_TOO_LARGE',
      });
    }

    const rawStatusCode = Number(err.status || err.statusCode || 500);
    const statusCode = rawStatusCode >= 400 && rawStatusCode <= 599 ? rawStatusCode : 500;
    const canExposeMessage = statusCode < 500 && typeof err.message === 'string';
    res.status(statusCode).json({
      error: canExposeMessage ? err.message : 'Internal server error',
      errorAr: 'حدث خطأ داخلي في الخادم',
      code: statusCode < 500 && err.code ? err.code : 'INTERNAL_ERROR',
      ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
    });
  });

  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    // Keep the specifier non-literal so esbuild does not bundle the Vite dev server
    // into the production build. Vite and its plugins are devDependencies only.
    const devServerModule = "./vite";
    const { setupVite } = await import(devServerModule);
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }



  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = process.env.NODE_ENV === 'production'
    ? preferredPort
    : await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, async () => {
    console.log(`Server running on http://localhost:${port}/`);

    // PM2 keeps the previous release serving until every new worker proves DB
    // connectivity and the complete critical schema contract. No background
    // writer is started on an outdated schema.
    try {
      await assertApplicationReady();
    } catch (error) {
      logError('[Startup] Readiness gate failed', error);
      server.close(() => process.exit(1));
      return;
    }

    // ─── Cluster-Safe Background Jobs ──────────────────────────
    // In PM2 cluster mode, only the primary worker (instance 0) runs cron jobs.
    // This prevents duplicate campaign sends, duplicate WhatsApp messages, etc.
    const isPrimaryWorker = !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';

    let stopInbound: (() => Promise<void>) | undefined;
    if (isPrimaryWorker) {
      if (process.env.SARI_INBOUND_WORKER !== 'external') {
        const { startInboundWorker } = await import('../messaging/inbound-worker');
        stopInbound = await startInboundWorker();
      }
      console.log('[Cluster] This is the PRIMARY worker — initializing cron jobs and polling');

      // Initialize Salla cron jobs
      initializeSallaCronJobs();

      // Initialize Order Tracking cron job
      startOrderTrackingJob();

      // Report blocked legacy review automation; no timer is registered.
      startReviewRequestJob();

      // Initialize Scheduled Campaigns cron job (runs every minute)
      startScheduledCampaignsJob();

      // Durable recipient-level campaign delivery with distributed admission.
      startCampaignDeliveryWorker();

      // Durable order status notifications coupled transactionally to the status change.
      startOrderStatusNotificationWorker();

      // Initialize Scheduled Messages cron job (runs every minute)
      startScheduledMessagesJob();

      // Initialize Usage Alerts cron job (runs every hour)
      startUsageAlertsCron();

      // Initialize Subscription Expiry Alerts cron job (runs daily at 9:00 AM)
      startSubscriptionExpiryCron();

      // Initialize Appointment Reminders cron job (runs every hour)
      startCronJobs();

      // Initialize Google Sheets Reports cron jobs (daily/weekly/monthly)
      startAllSheetsCronJobs();

      // Initialize Weekly Report cron job (runs every Sunday at 9:00 AM)
      initWeeklyReportCron();

      // Initialize Subscription Management cron jobs
      startSubscriptionJobs();

      // Durable, signed Byaan lifecycle delivery with retry/backoff.
      startByaanOutboxWorker();
      startCrmOutboxWorker();

      // Opt-in, PII-minimized merchant alerts for newly accepted Zid orders.
      startZidOrderNotificationWorker();

      // Durable Salla webhook effects with leases, retry and persistent replay protection.
      startSallaWebhookReceiptWorker();
      startSallaCreationEffectsWorker();

      // Durable Calendly invitee projection with canonical provider fetches.
      startCalendlyWebhookReceiptWorker();

      // Durable WooCommerce projections from signed, provider-registered events.
      startWooCommerceWebhookReceiptWorker();

      // Initialize Escalation Cascade job (runs every 60s — cascading phone alerts)
      startEscalationCascadeJob();

      // Initialize Coaching Trigger job (runs every 6h — Priority Engine micro-training)
      startCoachingTriggerJob();

      // Initialize Takeover Expiry job (runs every 60s — auto-clears expired takeovers & responds to pending messages)
      startTakeoverExpiryJob();

      // Initialize Follow-Up Reminders job (runs every 5min — sends proactive follow-ups to hesitant customers)
      startFollowUpJob();

      // Initialize Supervisor Recovery job (runs every 5min — re-engages silent customers with supervisor persona)
      startSupervisorRecoveryJob();

      // Retry explicitly enabled occasions within their Riyadh calendar day.
      startOccasionCampaignsJob();

      // Instance Expiry Check (runs daily at 8 AM)
      cron.schedule('0 8 * * *', async () => {
        try {
          console.log('[Cron] Running instance expiry check...');
          const { checkInstanceExpiry } = await import('../jobs/instance-expiry-check');
          await checkInstanceExpiry();
        } catch (error) {
          logError('[Cron] Instance expiry check failed', error);
        }
      });

      // Monthly Usage Reset (runs on the 1st of each month at 00:00)
      cron.schedule('0 0 1 * *', async () => {
        try {
          console.log('[Cron] Running monthly usage reset...');
          const { resetMonthlyUsage } = await import('../usage-tracking');
          await resetMonthlyUsage();
        } catch (error) {
          logError('[Cron] Monthly usage reset failed', error);
        }
      });

      // Message Delivery Log Cleanup — 30 day retention (runs daily at 3:00 AM)
      cron.schedule('0 3 * * *', async () => {
        try {
          const { cleanupOldDeliveryLogs } = await import('../routers-monitor');
          await cleanupOldDeliveryLogs();
        } catch (error) {
          logError('[Cron] Delivery log cleanup failed', error);
        }
      });

      // Distributed REST limiter cleanup — bounded and primary-worker only.
      cron.schedule('17 * * * *', async () => {
        try {
          const { pruneExpiredApiRateLimitWindows } = await import('../api/distributed-rate-limit');
          const deleted = await pruneExpiredApiRateLimitWindows();
          if (deleted > 0) console.log('[Cron] Expired API rate-limit windows pruned', { count: deleted });
        } catch (error) {
          logError('[Cron] API rate-limit cleanup failed', error);
        }
      });

      // Account deletion lifecycle (daily at 02:30). Failed requests are retained for manual review.
      cron.schedule('30 2 * * *', async () => {
        try {
          const { processDueAccountDeletions, purgeExpiredLegalRetentionRecords } = await import('../accounts/lifecycle');
          const result = await processDueAccountDeletions(25);
          const purgedRetentionRecords = await purgeExpiredLegalRetentionRecords(250);
          if (result.processed > 0 || result.review > 0) {
            console.log('[Cron] Account deletion processing complete', result);
          }
          if (purgedRetentionRecords > 0) {
            console.log('[Cron] Expired legal retention records purged', { count: purgedRetentionRecords });
          }
        } catch (error) {
          logError('[Cron] Account deletion processing failed', error);
        }
      });

      // WhatsApp Instance Health Check — detect disconnected instances (every 5 minutes)
      cron.schedule('*/5 * * * *', async () => {
        try {
          const { checkWhatsAppHealth } = await import('../jobs/whatsapp-health-check');
          await checkWhatsAppHealth();
        } catch (error) {
          logError('[Cron] WhatsApp health check failed', error);
        }
      });

      cron.schedule('*/10 * * * *', async () => {
        try { await (await import('../ai/stock-watch')).dispatchStockWatches(); }
        catch (error) { logError('[Cron] Stock notification check failed', error); }
      });

      // Super Sales Team daily lead scoring & campaign proposals refresh (03:30 UTC)
      cron.schedule('10 * * * *', async () => {
        try { await (await import('../ai/daily-market-brief')).runDailyMarketBriefs(); }
        catch (error) { logError('[Cron] Market research failed', error); }
      });
      cron.schedule('30 3 * * *', async () => {
        try {
          const { runDailyLeadIntelligenceJob } = await import('../ai/lead-scoring-engine');
          const result = await runDailyLeadIntelligenceJob();
          if (result.merchantsProcessed > 0) {
            console.log('[Cron] Daily lead intelligence refresh complete', result);
          }
        } catch (error) {
          logError('[Cron] Daily lead intelligence refresh failed', error);
        }
      });

      // Green API Partner & Pool orphan-instance reclamation (hourly)
      cron.schedule('15 * * * *', async () => {
        try {
          const { isGreenPartnerConfigured, cleanupExpiredPendingPartnerInstances } = await import('../channels/whatsapp/green-partner');
          if (isGreenPartnerConfigured()) {
            const summary = await cleanupExpiredPendingPartnerInstances(3);
            if (summary.deleted > 0) {
              console.log('[Cron] Reclaimed expired pending Green API partner instances', summary);
            }
          }
          const { reclaimExpiredAssignedPoolInstances } = await import('../channels/whatsapp/instance-pool');
          const poolSummary = await reclaimExpiredAssignedPoolInstances(3);
          if (poolSummary.recycled > 0) {
            console.log('[Cron] Reclaimed expired abandoned Green API pool instances', poolSummary);
          }
        } catch (error) {
          logError('[Cron] Green API partner/pool cleanup failed', error);
        }
      });

      // Start WhatsApp message polling only when explicitly enabled
      // (webhooks are primary in production)
      if (process.env.SARI_ENABLE_GREEN_POLLING === 'true') {
        setTimeout(async () => {
          console.log('[Polling] Initializing WhatsApp message polling...');
          await startAllPolling();
        }, 5000); // Wait 5 seconds for server to fully initialize
      }

    } else {
      console.log(`[Cluster] Worker ${process.env.NODE_APP_INSTANCE} — skipping cron jobs (handled by primary)`);
    }

    // Graceful shutdown handlers
    const gracefulShutdown = async (signal: string) => {
      console.log(`\n[Server] Received ${signal}. Starting graceful shutdown...`);

      const shutdownDeadline = setTimeout(() => process.exit(1), 30_000);
      shutdownDeadline.unref();
      const { stopAllPolling } = await import('../polling');
      stopAllPolling();
      await stopInbound?.();
      server.close(async () => {
        console.log('[Server] HTTP server closed');

        // Close database connection pool
        try {
          const { closeDb } = await import('../db');
          await closeDb();
        } catch (e) {
          console.error('[Server] Error closing DB pool:', e);
        }

        console.log('[Server] Graceful shutdown completed');
        process.exit(0);
      });

      // Force exit after 30 seconds if graceful shutdown fails
      setTimeout(() => {
        console.error('[Server] Forced shutdown after timeout');
        process.exit(1);
      }, 30000);
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    if (typeof process.send === 'function') {
      process.send('ready');
    }
  });
}

// Global process error handlers — prevent silent crashes
process.on('unhandledRejection', (reason) => {
  logError('Unhandled Promise Rejection', reason instanceof Error ? reason : new Error(String(reason)));
});

process.on('uncaughtException', (error) => {
  // The process may be corrupted after an uncaught exception. Let the process
  // supervisor restart it instead of serving traffic from an unknown state.
  logError('Uncaught Exception (fatal)', error);
  console.error('[CRITICAL] uncaughtException:', error?.message || error);
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});

startServer().catch(console.error);
