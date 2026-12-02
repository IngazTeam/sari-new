import { assertInboundSchema, claimInbound, executeInbound, recoverExpiredInbound } from './inbound-jobs';
import { inboundConcurrency, startInboundPump } from './inbound-pump';

export function isPrimaryInboundWorker(): boolean {
  return !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';
}

export async function startInboundWorker() {
  const concurrency = inboundConcurrency();
  const primaryWorker = isPrimaryInboundWorker();
  await assertInboundSchema();
  const stops:Array<()=>Promise<void>>=[];
  const stopChildren=async()=>{
    const results=await Promise.allSettled(stops.map(stop=>Promise.resolve().then(stop)));
    if(results.some(result=>result.status==='rejected'))throw Error('Worker shutdown incomplete');
  };
  try {
    const { startInteractionWorker } = await import('../ai/interaction-jobs');
    const stopInteractions = await startInteractionWorker();
    stops.push(stopInteractions);
    const { startEscalationReconciliationWorker } = await import('../ai/escalation-reconciliation');
    const stopReconciliation = await startEscalationReconciliationWorker();
    stops.push(stopReconciliation);
    const { startSalesOfferReconciliationWorker } = await import('../ai/sales-offer-reconciliation');
    const stopOfferReconciliation = await startSalesOfferReconciliationWorker();
    stops.push(stopOfferReconciliation);
    if (primaryWorker) {
      const { startBookingNotificationWorker } = await import('../booking-reschedule-notification');
      const stopBookingNotifications = await startBookingNotificationWorker();
      stops.push(stopBookingNotifications);
      const { startAppointmentReminderWorker } = await import('../appointment-reminders');
      const stopAppointmentReminders = await startAppointmentReminderWorker();
      stops.push(stopAppointmentReminders);
    }
    const { startLearningRecoveryWorker } = await import('../ai/learning-analysis-recovery');
    const stopLearningRecovery = await startLearningRecoveryWorker();
    stops.push(stopLearningRecovery);
    const { startLearningProviderRecoveryWorker } = await import('../ai/learning-provider-recovery');
    stops.push(await startLearningProviderRecoveryWorker());
    const { startAiSettlementWorker } = await import('../ai/budget-settlement');
    stops.push(await startAiSettlementWorker());
    const { startSalesGenerationRecoveryWorker } = await import('../ai/sales-generation-recovery');
    stops.push(await startSalesGenerationRecoveryWorker());
    const { startSalesReplyRecoveryWorker } = await import('../ai/sales-reply-recovery');
    stops.push(await startSalesReplyRecoveryWorker());
    if (primaryWorker) {
      const { startOrdinaryReplyUsageRecoveryWorker } = await import('../ai/ordinary-reply-usage');
      stops.push(await startOrdinaryReplyUsageRecoveryWorker());
    }
    const { startSalesPaymentAttributionWorker } = await import('../ai/sales-payment-attribution');
    stops.push(await startSalesPaymentAttributionWorker());
    const { startSalesOrderAttributionWorker } = await import('../ai/sales-order-attribution');
    stops.push(await startSalesOrderAttributionWorker());
    const { startDashboardStaffRecoveryWorker } = await import('../ai/staff-dashboard-reply');
    stops.push(await startDashboardStaffRecoveryWorker());
    const { startDashboardVoiceRecoveryWorker } = await import('../ai/staff-dashboard-voice');
    stops.push(await startDashboardVoiceRecoveryWorker());
    const { startAiBudgetAlertWorker } = await import('../ai/budget-alerts');
    stops.push(await startAiBudgetAlertWorker());
    const { startScheduledReplyWorker } = await import('./scheduled-reply-worker');
    stops.push(await startScheduledReplyWorker({ concurrency: 6, primaryWorker }));
    let nextRetentionAt = 0;
    const stopPump = startInboundPump({
      concurrency,
      maintain: async () => {
        if (!primaryWorker) return;
        await recoverExpiredInbound();
        if (Date.now() >= nextRetentionAt) {
          const { purgeCompletedInboundPayloads } = await import('./retention');
          await purgeCompletedInboundPayloads();
          nextRetentionAt = Date.now() + 60 * 60 * 1000;
        }
      },
      claim: () => claimInbound(),
      run: async job => {
        const { handleGreenAPIWebhook } = await import('../webhooks/greenapi');
        await executeInbound(job, handleGreenAPIWebhook);
      },
      onError: () => {
        // Never log payloads, provider URLs, or credentials from worker errors.
        console.error('[InboundWorker] Processing failed; durable state retained for recovery');
      },
    });
    return async () => { await stopPump(); await stopChildren(); };
  } catch(error) { await stopChildren().catch(()=>{}); throw error; }
}
