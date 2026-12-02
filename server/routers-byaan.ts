/**
 * Byaan Integration Router — tRPC endpoints for Byaan dashboard pages
 * 
 * These endpoints power the Byaan-only dashboard pages:
 * - Connection status & sync stats
 * - Trainees list with search/filter
 * - FAQs management
 * - Site content viewer
 * 
 * Status is available to members; operational data requires an active verified Byaan integration and feature permission.
 */

import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { merchantProcedure, permissionProcedure, router } from "./_core/trpc";
import { getPool } from './db';
import { byaanResyncRequest, byaanResyncLookup } from '../shared/byaan-resync';
import { requestReviewedByaanResync, readByaanResyncAttempt, readLatestByaanResync } from './integrations/byaan-resync';
import { byaanDashboardOverviewSchema } from '../shared/byaan-dashboard-overview';
import { hasPermission } from './_core/permissions';
import { byaanDataInput, byaanFaqChangeInput } from '../shared/byaan-data-workspace';
import { readByaanDataWorkspace } from './integrations/byaan-data-workspace';
import { readByaanConnectionWorkspace } from './integrations/byaan-connection-workspace';
import { ByaanDashboardFault, requireActiveByaanMerchant, toggleByaanDashboardFaq } from './integrations/byaan-dashboard-access';
import { byaanSalesReviewInput } from '../shared/byaan-sales-review';
import { byaanEnrollmentRecoveryInput } from '../shared/byaan-enrollment-recovery';
import { byaanSalesReviewAuthority, listByaanSalesOperations } from './integrations/byaan-sales-review';

// ═══════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════

async function dashboardGuard<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    const reason = error instanceof ByaanDashboardFault ? error.reason : 'unavailable';
    const faults = {
      stale: ['CONFLICT', 'تغير السؤال منذ المراجعة، حدّث البيانات وراجع التغيير'],
      unavailable: ['INTERNAL_SERVER_ERROR', 'Byaan dashboard data unavailable'],
      inactive: ['PRECONDITION_FAILED', 'يلزم ربط بيان وتوثيق ملكية النطاق للوصول إلى هذه البيانات'],
      forbidden: ['FORBIDDEN', 'ليست لديك صلاحية إدارة معرفة بيان'],
      missing: ['NOT_FOUND', 'السؤال غير موجود'],
      rate_limited: ['TOO_MANY_REQUESTS', 'انتظر قليلاً قبل إعادة المزامنة (الحد: 3 كل 5 دقائق)'],
      provider: ['BAD_GATEWAY', 'تعذر طلب المزامنة من بيان'],
    } as const;
    const [code, message] = faults[reason];
    throw new TRPCError({ code, message });
  }
}

function sanitizeForTRPC(data: any): any {
  if (data === null || data === undefined) return data;
  if (data instanceof Buffer || data instanceof Uint8Array) return undefined;
  if (data instanceof Date) return data.toISOString();
  if (typeof data === 'bigint') return Number(data);
  if (Array.isArray(data)) return data.map(sanitizeForTRPC);
  if (typeof data === 'object') {
    const clean: any = {};
    for (const [key, val] of Object.entries(data)) {
      if (key === 'embedding') continue;
      const sanitized = sanitizeForTRPC(val);
      if (sanitized !== undefined) clean[key] = sanitized;
    }
    return clean;
  }
  return data;
}

function parseEnrolledCourseNames(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .slice(0, 100)
      .map((course) => {
        if (typeof course === 'string') return course.trim().substring(0, 255);
        if (course && typeof course === 'object' && typeof course.name === 'string') {
          return course.name.trim().substring(0, 255);
        }
        return '';
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function readByaanTelemetrySummary(merchantId: number) {
  const pool = await getPool();
  if (!pool) {
    return {
      conversions: { total: 0, completed: 0 },
      crmOutbox: { pending: 0, delivered: 0, failed: 0 },
    };
  }
  const [[convRows], [outboxRows]] = await Promise.all([
    pool.execute<any[]>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM sari_conversions
        WHERE merchant_id = ?`,
      [merchantId],
    ).catch(() => [[{ total: 0, completed: 0 }]]),
    pool.execute<any[]>(
      `SELECT
         SUM(CASE WHEN status = 'pending' AND error_code IS NULL THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
         SUM(CASE WHEN status = 'failed' OR (status = 'pending' AND error_code IS NOT NULL) THEN 1 ELSE 0 END) AS failed
         FROM byaan_crm_outbox
        WHERE merchant_id = ?`,
      [merchantId],
    ).catch(() => [[{ pending: 0, delivered: 0, failed: 0 }]]),
  ]);
  const conv = (Array.isArray(convRows) ? convRows[0] : undefined) ?? {};
  const outbox = (Array.isArray(outboxRows) ? outboxRows[0] : undefined) ?? {};
  return {
    conversions: {
      total: Number(conv.total || 0),
      completed: Number(conv.completed || 0),
    },
    crmOutbox: {
      pending: Number(outbox.pending || 0),
      delivered: Number(outbox.delivered || 0),
      failed: Number(outbox.failed || 0),
    },
  };
}

// ═══════════════════════════════════════════════════════════════
// Router
// ═══════════════════════════════════════════════════════════════

export const byaanRouter = router({
  dashboardOverview: merchantProcedure.query(async ({ ctx }) => dashboardGuard(async () => {
    const access = { trainees: hasPermission(ctx.merchantRole, 'customers.manage'), faqs: hasPermission(ctx.merchantRole, 'bot_settings.manage'), site: hasPermission(ctx.merchantRole, 'bot_settings.manage'), sales: hasPermission(ctx.merchantRole, 'orders.manage'), integrations: hasPermission(ctx.merchantRole, 'integrations.manage') };
    const connection = await readByaanConnectionWorkspace(ctx.user.id, ctx.merchantId);
    const lastRequest = access.integrations ? await readLatestByaanResync(ctx.user.id, ctx.merchantId) : null;
    return byaanDashboardOverviewSchema.parse({ connection, access, lastRequest });
  })),
  requestResync: permissionProcedure('integrations.manage').input(byaanResyncRequest).mutation(async ({ ctx, input }) =>
    dashboardGuard(() => requestReviewedByaanResync(ctx.user.id, ctx.merchantId, input))),
  resyncAttempt: permissionProcedure('integrations.manage').input(byaanResyncLookup).query(async ({ ctx, input }) =>
    dashboardGuard(() => readByaanResyncAttempt(ctx.user.id, ctx.merchantId, input))),

  dataWorkspace: merchantProcedure.input(byaanDataInput).query(async ({ ctx, input }) => dashboardGuard(async () => {
    const permission = input.kind === 'trainees' ? 'customers.manage' : 'bot_settings.manage';
    if (!hasPermission(ctx.merchantRole, permission)) throw new ByaanDashboardFault('forbidden');
    return readByaanDataWorkspace(ctx.user.id, ctx.merchantId, input);
  })),
  changeFaq: permissionProcedure('bot_settings.manage').input(byaanFaqChangeInput).mutation(async ({ ctx, input }) =>
    dashboardGuard(async () => ({ actorId: ctx.user.id, merchantId: ctx.merchantId, faqId: input.faqId, ...await toggleByaanDashboardFaq(ctx.user.id, ctx.merchantId, input) }))),


  recoverEnrollmentProjection: permissionProcedure('orders.manage').input(byaanEnrollmentRecoveryInput).mutation(async ({ ctx, input }) => {
    try {
      const { recoverByaanEnrollmentProjection } = await import('./ai/byaan-enrollment-agreements');
      return await recoverByaanEnrollmentProjection(ctx.merchantId, ctx.user.id, input);
    } catch { throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'تعذر التحقق من استعادة نتيجة اتفاق بيان' }); }
  }),

  salesReviewAccess: permissionProcedure('orders.manage').query(async ({ ctx }) => {
    try { return await byaanSalesReviewAuthority(ctx.merchantId, ctx.user.id); }
    catch { throw new TRPCError({ code: 'FORBIDDEN', message: 'تعذر التحقق من صلاحية مراجعة عمليات بيان' }); }
  }),
  listSalesOperations: permissionProcedure('orders.manage').input(byaanSalesReviewInput).query(async ({ ctx, input }) => {
    try { return await listByaanSalesOperations(ctx.merchantId, ctx.user.id, input); }
    catch { throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'تعذر قراءة سجل عمليات بيان' }); }
  }),

  // ── Get connection status + sync stats + conversion/outbox telemetry ──
  getStatus: merchantProcedure.query(async ({ ctx }) => dashboardGuard(async () => {
    const workspace = await readByaanConnectionWorkspace(ctx.user.id, ctx.merchantId);
    const connected = workspace.managedContent && !!workspace.verifiedAt && ['configured', 'syncing', 'paused', 'error'].includes(workspace.state);
    const telemetry = await readByaanTelemetrySummary(ctx.merchantId);
    return {
      actorId: ctx.user.id, merchantId: ctx.merchantId,
      connected, verificationPending: workspace.state === 'pending_verification',
      integrationSource: workspace.source,
      connection: workspace.present ? {
        tenantDomain: workspace.tenantDomain,
        syncStatus: workspace.state === 'configured' ? 'active' : workspace.state,
        lastSyncAt: workspace.lastSyncAt, hasSyncErrors: workspace.hasSyncErrors,
        isActive: connected,
      } : undefined,
      stats: { trainees: workspace.counts.activeTrainees, faqs: workspace.counts.activeFaqs, courses: workspace.counts.catalog, sitePages: workspace.counts.sitePages },
      telemetry,
    };
  })),

  getTelemetrySummary: permissionProcedure('orders.manage').query(async ({ ctx }) => dashboardGuard(async () => {
    await readByaanConnectionWorkspace(ctx.user.id, ctx.merchantId);
    return await readByaanTelemetrySummary(ctx.merchantId);
  })),

  // ── Get trainees list ──
  getTrainees: permissionProcedure('customers.manage')
    .input(z.object({
      search: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(200).default(50),
      cursor: z.number().int().positive().max(2147483647).optional(),
    }).strict().optional())
    .query(async ({ ctx, input }) => dashboardGuard(async () => {
      const { merchant } = await requireActiveByaanMerchant(ctx.merchantId);

      const { getByaanTraineePage } = await import('./integrations/byaan');
      const page = await getByaanTraineePage(merchant.id, {
        search: input?.search,
        limit: input?.limit || 50,
        cursor: input?.cursor,
      });

      // Parse enrolled_courses JSON
      return sanitizeForTRPC({
        items: page.items.map((t) => ({
          id: t.id,
          externalId: t.external_id,
          name: t.name,
          phone: t.phone,
          email: t.email,
          enrolledCourses: parseEnrolledCourseNames(t.enrolled_courses),
          status: t.status,
          syncedAt: t.synced_at,
          createdAt: t.created_at,
        })),
        nextCursor: page.nextCursor,
      });
    })),

  // ── Get FAQs ──
  getFaqs: permissionProcedure('bot_settings.manage')
    .input(z.object({
      limit: z.number().int().min(1).max(200).default(50),
      cursor: z.number().int().positive().max(2147483647).optional(),
    }).strict().optional())
    .query(async ({ ctx, input }) => dashboardGuard(async () => {
      const { merchant } = await requireActiveByaanMerchant(ctx.merchantId);

      const { getByaanFaqPage } = await import('./integrations/byaan');
      const page = await getByaanFaqPage(merchant.id, {
        limit: input?.limit || 50,
        cursor: input?.cursor,
      });

      return sanitizeForTRPC({
        items: page.items.map((f) => ({
          id: f.id,
          question: f.question,
          answer: f.answer,
          category: f.category,
          isActive: f.is_active === 1,
          useInBot: f.use_in_bot === 1,
          syncedAt: f.synced_at,
        })),
        nextCursor: page.nextCursor,
      });
    })),

  // ── Toggle FAQ active/useInBot ──
  toggleFaq: permissionProcedure('bot_settings.manage')
    .input(z.object({
      faqId: z.number().int().positive().max(2147483647),
      field: z.enum(['is_active', 'use_in_bot']),
      value: z.boolean(),
    }).strict())
    .mutation(async ({ ctx, input }) => dashboardGuard(() => toggleByaanDashboardFaq(ctx.user.id, ctx.merchantId, input))),

  // ── Get site content ──
  getSiteContent: permissionProcedure('bot_settings.manage').query(async ({ ctx }) => dashboardGuard(async () => {
    const { merchant } = await requireActiveByaanMerchant(ctx.merchantId);

    const pool = await getPool();
    if (!pool) throw new ByaanDashboardFault('unavailable');

    const [rows] = await pool.execute(
      `SELECT id, page_type, title, content, synced_at
       FROM byaan_site_content WHERE merchant_id = ? ORDER BY page_type`,
      [merchant.id],
    );
    return sanitizeForTRPC(rows);
  })),

  // ── Trigger resync from Sari side ──
  triggerResync: permissionProcedure('integrations.manage').mutation(async ({ ctx }) => dashboardGuard(async () => {
    const { merchant } = await requireActiveByaanMerchant(ctx.merchantId);

    const { requestByaanResync } = await import('./integrations/byaan');
    const result = await requestByaanResync(merchant.id, ctx.user.id);
    if (!result.success) throw new ByaanDashboardFault('provider');
    return { success: true, message: 'قبل بيان طلب المزامنة؛ لم نتأكد من اكتمالها بعد', receipt: result.receipt };

  })),
});
