import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { protectedProcedure, router } from '../_core/trpc';
import { getMerchantByUserId } from '../db';
import {
  autoProvisionWorkspaceWhatsApp,
  confirmWorkspaceRequest,
  listWorkspaceRequests,
  requestWorkspacePairingCode,
  workspaceQR,
} from '../whatsapp/tenant-workspace';

const ref = z.object({ requestId: z.number().int().positive(), source: z.enum(['current', 'legacy']).default('current') }).strict();
const pairingInput = z.object({
  phoneNumber: z.string().trim().min(8).max(25),
  requestId: z.number().int().positive().optional(),
  source: z.enum(['current', 'legacy']).default('current'),
  instanceId: z.number().int().positive().optional(),
}).strict().refine(
  v => (v.requestId !== undefined) !== (v.instanceId !== undefined),
  'Provide either requestId or instanceId',
);
const autoProvisionInput = z.object({
  phoneNumber: z.string().trim().max(25).optional(),
  businessName: z.string().trim().max(255).optional(),
}).strict().optional();

async function merchantId(userId: number) {
  const merchant = await getMerchantByUserId(userId);
  if (!merchant) throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access required' });
  return merchant.id;
}

export const whatsappWorkspaceRouter = router({
  requests: protectedProcedure.query(async ({ ctx }) => listWorkspaceRequests(await merchantId(ctx.user.id))),
  qr: protectedProcedure.input(ref).query(async ({ ctx, input }) => workspaceQR(await merchantId(ctx.user.id), input)),
  confirm: protectedProcedure.input(ref).query(async ({ ctx, input }) => confirmWorkspaceRequest(await merchantId(ctx.user.id), input)),
  autoProvision: protectedProcedure
    .input(autoProvisionInput)
    .mutation(async ({ ctx, input }) => autoProvisionWorkspaceWhatsApp(await merchantId(ctx.user.id), input)),
  pairingCode: protectedProcedure
    .input(pairingInput)
    .mutation(async ({ ctx, input }) => {
      const mId = await merchantId(ctx.user.id);
      const target = input.instanceId !== undefined
        ? { instanceId: input.instanceId }
        : { requestId: input.requestId!, source: input.source };
      return requestWorkspacePairingCode(mId, target, input.phoneNumber);
    }),
});
