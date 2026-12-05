ALTER TABLE whatsapp_inbound_jobs ADD COLUMN merchant_voice_proof JSON NULL;
--> statement-breakpoint
ALTER TABLE merchant_onboarding_sessions ADD COLUMN voice_url_digest CHAR(64) NULL;
