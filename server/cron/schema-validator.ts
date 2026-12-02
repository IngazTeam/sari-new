/**
 * Database Schema Validator — NQ-4 Fix
 * 
 * Runs at startup to verify critical tables exist in the database.
 * Startup and /ready require all critical entries; optional entries remain warnings.
 * 
 * Design:
 * - Checks for tables that are critical to the AI pipeline
 * - Logs WARN for missing tables (not ERROR — system can degrade gracefully)
 * - Called once from server startup after DB connection is established
 */

import {OCCASION_AUTHORIZATION_REQUIREMENTS} from '../occasion-authorization';
import {ZID_SYNC_REQUIREMENTS} from '../integrations/zid-sync-schema';
import { inspectSchemaRequirements, type SchemaRequirement } from '../db/schema-readiness';
import { WHATSAPP_PRIMARY_SCHEMA_REQUIREMENTS } from '../channels/whatsapp/schema-readiness';
import { SALLA_CREATION_EFFECT_REQUIREMENTS } from '../integrations/salla-creation-effects';
import { CONVERSION_HISTORY_REQUIREMENTS } from '../integrations/api-conversion-history';
import { BYAAN_SALES_OPERATION_REQUIREMENTS } from '../integrations/byaan-sales-operations';

// These names are the deployed Drizzle names, including legacy camelCase tables.
export const CRITICAL_SCHEMA_REQUIREMENTS: readonly SchemaRequirement[] = [
  ...OCCASION_AUTHORIZATION_REQUIREMENTS,
  ...SALLA_CREATION_EFFECT_REQUIREMENTS,
  ...ZID_SYNC_REQUIREMENTS,
  ...CONVERSION_HISTORY_REQUIREMENTS,
  ...BYAAN_SALES_OPERATION_REQUIREMENTS,
  {table:'zid_products',columns:['zid_store_id','track_inventory','has_variants'],uniqueIndexes:[{name:'zid_products_merchant_store_product_unique',columns:['merchant_id','zid_store_id','zid_product_id']}]},
  { table:'ai_sales_order_links',columns:['merchant_id','order_fact_id','order_fact_digest','order_key','source_row_id','local_order_id','link_digest','snapshot'],
    uniqueIndexes:[{name:'uq_sales_link_fact',columns:['merchant_id','order_fact_id']},{name:'uq_sales_link_order',columns:['merchant_id','order_key']},{name:'uq_sales_link_local',columns:['merchant_id','local_order_id']}] },
  { table: 'appointment_reminders', columns: ['appointment_reference','source_message_id','hours_before','terms_hash','snapshot','snapshot_hash','dispatch_text','due_at','expires_at','cancelled_at','cancellation_source_id','claim_token','dispatch_started_at','delivery_state','next_check_at'],
    uniqueIndexes: [{ name: 'uq_appointment_reminder_source', columns: ['merchant_id','source_message_id'] }, { name: 'uq_appointment_reminder_terms', columns: ['merchant_id','appointment_reference','hours_before','terms_hash'] }],
    checkConstraints: [{ name: 'chk_appointment_reminder_hours', expression: 'hours_before IN (1,24)', enforced: true }, { name: 'chk_appointment_reminder_window', expression: 'expires_at>due_at', enforced: true }] },
  { table: "booking_notification_reviews", columns: ["notification_id", "booking_reference", "actor_user_id", "request_id", "request_hash", "evidence_hash", "outcome", "delivery_state", "projected", "reason", "created_at"], uniqueIndexes: [{ name: "uq_booking_notice_review_request", columns: ["merchant_id", "request_id"] }] },
  { table: 'booking_reschedule_notifications', columns: ['kind', 'confirmation_id', 'cancellation_id', 'reschedule_id', 'snapshot_hash', 'claim_token', 'dispatch_started_at', 'delivery_state', 'next_check_at'],
    uniqueIndexes: [{ name: 'uq_booking_notice_move', columns: ['merchant_id', 'reschedule_id'] }] },
  { table: 'ai_budget_policies', columns: ['scope_key', 'version', 'daily_limit_micro_usd', 'enabled'] },
  { table: 'ai_price_cards', columns: ['provider', 'model', 'version', 'input_micro_usd_per_million', 'output_micro_usd_per_million', 'flat_micro_usd', 'max_input_tokens', 'enabled'] },
  { table: 'ai_price_card_revisions', columns: ['id', 'provider', 'model', 'version', 'origin', 'actor_id', 'reference', 'request_id', 'request_digest', 'snapshot', 'snapshot_digest', 'created_at'] },
  { table: 'ai_budget_periods', columns: ['scope_key', 'period_start', 'limit_micro_usd', 'reserved_micro_usd', 'spent_micro_usd'] },
  { table: 'ai_usage_reservations', columns: ['reservation_key', 'request_id', 'scope_key', 'period_start', 'price_version', 'state', 'reconciliation_reference', 'reconciled_by','usage_prompt_tokens','usage_completion_tokens','usage_received_at','settlement_token','settlement_lease_until','settlement_next_at','settlement_attempts','settlement_last_error'] },
  { table: 'users', columns: ['account_status', 'email_verified_at', 'deletion_requested_at'] },
  { table: 'auth_sessions', columns: ['token_id_hash', 'expires_at', 'revoked_at'] },
  { table: 'auth_login_attempts', columns: ['email_hash', 'ip_hash', 'attempted_at'] },
  { table: 'api_rate_limit_windows', columns: ['bucket_hash', 'window_started_at', 'expires_at', 'request_count'] },
  { table: 'email_verification_tokens', columns: ['token', 'request_ip_hash', 'expires_at', 'is_used'] },
  { table: 'consent_receipts', columns: ['subject_reference_hash', 'document_version', 'ip_hash', 'user_agent_hash'] },
  { table: 'data_subject_requests', columns: ['request_type', 'status', 'due_at', 'processing_scheduled_at'] },
  { table: 'legal_retention_records', columns: ['subject_reference_hash', 'encrypted_payload', 'retain_until'] },
  { table: 'merchant_members', columns: ['merchant_id', 'user_id', 'role', 'is_active'] },
  { table: 'merchant_invitations', columns: ['token', 'recipient_hash', 'accepted_by_user_id', 'status', 'expires_at'] },
  { table: 'platform_integrations', columns: [
    'webhook_endpoint_id', 'webhook_auth_hash', 'webhook_signing_secret', 'webhook_subscription_uri',
  ] },
  { table: 'calendly_appointments', columns: ['merchant_id', 'invitee_uri', 'provider_updated_at'] },
  { table: 'calendly_webhook_receipts', columns: ['event_key', 'status', 'available_at', 'claimed_at'] },
  { table: 'woocommerce_settings', columns: ['consumer_key', 'consumer_secret', 'connectionStatus', 'webhook_endpoint_id', 'webhook_signing_secret'] },
  { table: 'woocommerce_products', columns: ['merchant_id', 'woo_product_id', 'provider_updated_at'] },
  { table: 'woocommerce_orders', columns: ['merchant_id', 'woo_order_id', 'provider_updated_at'] },
  { table: 'woocommerce_sync_logs', columns: ['merchant_id', 'sync_type', 'status'] },
  { table: 'woocommerce_webhook_registrations', columns: ['merchant_id', 'topic', 'webhook_id'] },
  { table: 'woocommerce_webhook_receipts', columns: ['merchant_id', 'delivery_id', 'status', 'available_at'] },
  { table: 'zid_webhooks', columns: ['payload_hash', 'attempt_count', 'claimed_at'] },
  { table: 'zid_orders', columns: ['zid_store_id'], uniqueIndexes: [{ name: 'zid_orders_merchant_store_order_unique', columns: ['merchant_id','zid_store_id','zid_order_id'] }] },
  { table: 'zid_order_notification_outbox', columns: ['zid_store_id', 'event_key', 'status', 'available_at', 'claimed_at'] },
  { table: 'zid_oauth_states', columns: ['state_hash', 'session_hash', 'connection_revision', 'expires_at', 'consumed_at'] },
  { table: 'sheets_oauth_states', columns: ['state_hash', 'session_hash', 'source_hash', 'expires_at', 'consumed_at'], uniqueIndexes: [{name:'uq_sheets_oauth_state',columns:['state_hash']},{name:'uq_sheets_oauth_merchant_user',columns:['merchant_id','user_id']}] },
  { table: 'calendar_oauth_states', columns: ['state_hash', 'session_hash', 'source_hash', 'expires_at', 'consumed_at'], uniqueIndexes: [{name:'uq_calendar_oauth_state',columns:['state_hash']},{name:'uq_calendar_oauth_merchant_user',columns:['merchant_id','user_id']}] },
  { table: 'sheets_setup_attempts', columns: ['execution_hash','source_hash','state','receipt','receipt_hash','lease_until'],uniqueIndexes:[{name:'uq_sheets_setup_request',columns:['merchant_id','request_id']}] },
  { table: 'product_category_receipts', columns: ['actor_id','input_hash','result'], uniqueIndexes:[{name:'uq_product_category_request',columns:['merchant_id','request_id']}] },
  { table: 'product_detail_receipts', columns: ['actor_id','product_id','input_hash','result'], uniqueIndexes:[{name:'uq_product_detail_request',columns:['merchant_id','request_id']}] },
  { table: 'merchants', columns: [
    'timezone', 'integration_source', 'provision_idempotency_hash', 'provision_payload_hash',
    'escalation_phones', 'emergency_phone',
  ] },
  { table: 'products' }, { table: 'conversations', columns: ['deal_stage', 'loss_reason', 'stalled_since', 'payment_link_sent_at', 'supervisor_intervened_at', 'supervisor_reason', 'handoff_version', 'automation_after_message_id'] },
  { table: 'messages', columns: ['sender_type'] }, { table: 'orders', columns: ['payment_status', 'fulfillment_state', 'stock_deducted', 'stock_restored', 'oversold_review_required', 'shipping_city', 'shipping_address'] }, { table: 'discount_codes' },
  { table: 'merchant_payment_settings', columns: ['auto_checkout_enabled', 'tax_mode', 'tax_bps', 'shipping_mode', 'shipping_flat_minor', 'free_shipping_threshold_minor'] },
  { table: 'order_fulfillment_events', columns: ['merchant_id', 'order_id', 'event_type', 'status', 'payload_json'], uniqueIndexes: [{ name: 'uq_order_fulfillment_event', columns: ['order_id', 'event_type'] }] },
  { table: 'bot_settings', columns: ['auto_discount_enabled', 'auto_discount_max_percent', 'auto_discount_expire_hours', 'custom_instructions'] },
  { table: 'whatsappConnections', columns: ['apiToken'] },
  { table: 'whatsapp_connection_requests', columns: ['apiToken'] },
  ...WHATSAPP_PRIMARY_SCHEMA_REQUIREMENTS,
  { table: 'whatsapp_message_deliveries', columns: ['idempotency_key', 'provider_message_id', 'status', 'request_json'] },
  {
    table: 'whatsapp_disconnect_incidents',
    columns: ['merchant_id', 'instance_id', 'detected_at', 'alerts_sent', 'next_alert_at', 'resolved_at', 'open_instance_id'],
    generatedColumns: [{
      name: 'open_instance_id',
      expression: 'CASE WHEN resolved_at IS NULL THEN instance_id ELSE NULL END',
      storage: 'virtual',
    }],
    uniqueIndexes: [{ name: 'uq_whatsapp_disconnect_open_instance', columns: ['open_instance_id'] }],
    checkConstraints: [{
      name: 'whatsapp_disconnect_alert_count_check',
      expression: 'alerts_sent >= 0 AND alerts_sent <= 2',
      enforced: true,
    }],
  },
  {
    table: 'order_notifications',
    columns: ['event_key', 'delivery_status', 'attempts', 'available_at', 'claimed_at', 'reviewed_at', 'reviewed_by_user_id', 'claim_token'],
    uniqueIndexes: [{ name: 'uq_order_notification_event', columns: ['merchant_id', 'event_key'] }],
  },
  { table: 'order_notification_authorizations', columns: ['notification_id','merchant_id','order_id','actor_id','receipt_id','event_key','request_key','contract_digest','reviewed_contract'],
    uniqueIndexes: [{ name:'uq_order_notice_authorization',columns:['notification_id'] },{ name:'uq_order_notice_authorization_event',columns:['merchant_id','event_key'] },{ name:'uq_order_notice_authorization_request',columns:['merchant_id','request_key'] }] },
  {
    table: 'notification_templates',
    columns: ['merchant_id', 'status', 'template', 'enabled'],
    uniqueIndexes: [{ name: 'uq_notification_template_merchant_status', columns: ['merchant_id', 'status'] }],
  },
  { table: 'subscription_plans', columns: ['conversation_limit', 'message_limit', 'voice_message_limit'] },
  { table: 'merchant_subscriptions', columns: ['conversations_used', 'messages_used', 'voice_messages_used', 'last_reset_at'] },
  { table: 'payment_transactions', columns: ['tap_charge_id', 'metadata'] },
  { table: 'order_payments', columns: ['last_webhook_status', 'last_webhook_at'] },
  { table: 'sales_followups', columns: ['processing_token', 'schedule_timezone'] },
  { table: 'sales_followup_policies', columns: ['enabled', 'time_zone', 'revision', 'weekly_limit'] },
  { table: 'sales_followup_dispatches', columns: ['followup_id', 'customer_phone', 'admitted_at', 'state'] },
  { table: 'sari_api_keys' }, { table: 'sari_platform_keys' },
  { table: 'campaign_optouts' },
  { table: 'campaign_consent_receipts', columns: ['merchant_id', 'customer_phone', 'decision', 'provider_event_digest', 'decided_at'] },
  { table: 'campaign_consent_state', columns: ['merchant_id', 'customer_phone', 'status', 'last_decided_at', 'last_receipt_id'] },
  { table: 'campaign_delivery_outbox', columns: ['campaign_id', 'merchant_id', 'customer_phone', 'status', 'processing_token', 'quota_subscription_id', 'quota_reserved', 'quota_period_start', 'available_at', 'claimed_at'] },
  { table: 'campaign_dispatch_rate_limits', columns: ['merchant_id', 'window_started_at', 'reserved_count'] },
  { table: 'occasion_campaigns', columns: ['campaign_id', 'merchantId', 'occasionType', 'year', 'enabled', 'status'] },
  { table: 'merchant_onboarding_answers' },
  { table: 'session_contexts', columns: ['version'] }, { table: 'whatsapp_inbound_jobs', columns: ['lease_token', 'reply_plan_json', 'partition_key'] }, { table: 'whatsapp_scheduled_replies', columns: ['partition_key', 'reply_plan_json', 'effect_index', 'next_dispatch_at', 'lease_token', 'status'], uniqueIndexes: [{ name: 'uq_scheduled_reply_event', columns: ['event_key'] }] }, { table: 'sari_coaching_sessions' }, { table: 'sari_coaching_questions' },
  { table: 'ai_learning_analysis_jobs', columns: ['source_digest','claim_token','response_hash','recovery_token','recovery_lease_until','recovery_next_at','recovery_attempts','recovery_last_error','recovered_at','ai_reservation_key','provider_receipt'] },
  { table: 'ai_learning_policy_reviews', columns: ['merchant_id','proposal_id','revision','request_id','payload_digest','source_digest','suite_digest','assessment'],
    uniqueIndexes: [{ name: 'uq_learning_review_request', columns: ['merchant_id','request_id'] },
      { name: 'uq_learning_review_revision', columns: ['merchant_id','proposal_id','revision'] }] },
  { table: 'ai_learning_policy_candidates', columns: ['merchant_id','proposal_id','review_id','version','request_id','payload_digest','source_digest','baseline_digest','artifact_digest','bundle'],
    uniqueIndexes: [{ name: 'uq_learning_candidate_request', columns: ['merchant_id','request_id'] },
      { name: 'uq_learning_candidate_version', columns: ['merchant_id','proposal_id','version'] }] },
  { table: 'sari_learning_signals' }, { table: 'sari_behavioral_dna' },
  { table: 'ai_learning_policy_output_reviews', columns: ['run_id','revision','request_id','payload_digest','run_digest','rubric_digest','review_digest','review','outcome','actor_user_id'],
    uniqueIndexes: [{ name: 'uq_output_review_request', columns: ['merchant_id','request_id'] }, { name: 'uq_output_review_revision', columns: ['merchant_id','run_id','revision'] }] },
  { table:'ai_learning_policy_evaluations',columns:['merchant_id','candidate_id','request_id','payload_digest','artifact_digest','route_digest','provider','model','recipe','state'],
    uniqueIndexes:[{name:'uq_policy_eval_request',columns:['merchant_id','request_id']}] },
  { table:'ai_learning_policy_evaluation_samples',columns:['run_id','ordinal','input_digest','state','claim_token','reservation_key','response_text','response_metadata','response_digest'],
    uniqueIndexes:[{name:'uq_policy_eval_sample',columns:['run_id','case_id','arm']},{name:'uq_policy_eval_reservation',columns:['reservation_key']}] },
  { table: 'sari_escalation_queue', columns: ['source_message_id', 'handoff_version'] },
  { table: 'sales_escalation_relays', columns: ['escalation_id', 'ownership_version', 'status', 'quoted_message_id', 'review_revision', 'reconciled_at', 'teaching_recorded_at', 'next_reconcile_at', 'last_reconcile_error'] },
  { table: 'sales_escalation_reviews', columns: ['merchant_id', 'relay_id', 'actor_user_id', 'revision', 'evidence_hash', 'outcome', 'note'],
    uniqueIndexes: [{ name: 'uq_relay_review', columns: ['merchant_id', 'relay_id', 'revision'] }] },
  { table: 'customer_profiles', columns: ['memory_version', 'last_enriched_message_id', 'memory_forget_before_message_id'] },
  { table: 'customer_memory_facts', columns: ['value_json', 'source_kind', 'source_message_id', 'expires_at', 'deleted'],
    uniqueIndexes: [{ name: 'uq_memory_profile_field', columns: ['profile_id', 'field_key'] }] },
  { table: 'knowledge_sections', columns: ['embedding_content_hash', 'valid_until', 'provenance'] },
  { table: 'ai_sales_playbooks' }, { table: 'ai_sales_sector_settings', columns: ['playbook_id', 'revision', 'updated_by'] }, { table: 'knowledge_changelog' }, { table: 'sari_response_cache' },
  { table: 'sales_quotations', columns: ['checkout_snapshot', 'external_provider', 'external_snapshot', 'execution_state', 'external_result',
    'execution_attempt_id', 'execution_started_at', 'external_order_key', 'external_reconciliation', 'projection_pending'] }, { table: 'sales_targets' }, { table: 'quotation_templates' },
  { table: 'sari_ai_directives' }, { table: 'sari_strategy_metrics' },
  { table: 'sari_quality_metrics' }, { table: 'sari_weekly_reports' },
  { table: 'media_library' }, { table: 'sari_activity_log' }, { table: 'supervisor_interventions' },
  { table: 'byaan_connections', columns: ['verified_at', 'verification_token_hash', 'webhook_secret'] },
  { table: 'byaan_webhook_receipts' }, { table: 'byaan_outbox' },
  { table: 'byaan_trainees' }, { table: 'byaan_faqs' },
  { table: 'byaan_site_content' }, { table: 'sari_conversions' },
  { table: 'message_delivery_log' }, { table: 'sari_personality_settings' },
] as const;

const IMPORTANT_SCHEMA_REQUIREMENTS: readonly SchemaRequirement[] = [
  { table: 'merchant_knowledge_docs' }, { table: 'virtual_agents' },
  { table: 'salla_connections' },
] as const;

/**
 * Validate that critical database tables exist.
 * Call after DB connection is established.
 * 
 * @returns Object with validation results
 */
export async function validateDatabaseSchema(options: { log?: boolean } = {}): Promise<{
  allCritical: boolean;
  missing: string[];
  warnings: string[];
}> {
  const missing: string[] = [];
  const warnings: string[] = [];

  try {
    missing.push(...await inspectSchemaRequirements(CRITICAL_SCHEMA_REQUIREMENTS));
    warnings.push(...await inspectSchemaRequirements(IMPORTANT_SCHEMA_REQUIREMENTS));

    // Log results
    if (options.log !== false && missing.length > 0) {
      console.error(`[SchemaValidator] ❌ CRITICAL tables missing: ${missing.join(', ')}`);
      console.error('[SchemaValidator] Run: npm run db:push to sync schema');
    }

    if (options.log !== false && warnings.length > 0) {
      console.warn(`[SchemaValidator] ⚠️ Optional tables missing: ${warnings.join(', ')}`);
    }

    if (options.log !== false && missing.length === 0 && warnings.length === 0) {
      console.log('[SchemaValidator] ✅ All tables verified');
    } else if (options.log !== false && missing.length === 0) {
      console.log(`[SchemaValidator] ✅ All critical tables OK (${warnings.length} optional missing)`);
    }

    return {
      allCritical: missing.length === 0,
      missing,
      warnings,
    };
  } catch (error) {
    console.error('[SchemaValidator] Error during validation:', error);
    return { allCritical: false, missing: ['(validation error)'], warnings: [] };
  }
}
