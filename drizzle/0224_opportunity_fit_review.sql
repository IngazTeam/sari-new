SET @sari_fit_ddl = IF(EXISTS(SELECT 1 FROM information_schema.columns
  WHERE table_schema=DATABASE() AND table_name='sales_opportunity_reviews' AND column_name='fit_review'),
  'SELECT 1','ALTER TABLE sales_opportunity_reviews ADD COLUMN fit_review JSON NULL');
--> statement-breakpoint
PREPARE sari_fit_stmt FROM @sari_fit_ddl;
--> statement-breakpoint
EXECUTE sari_fit_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_fit_stmt;
