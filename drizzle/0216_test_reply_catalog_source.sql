ALTER TABLE `testMessages`
  MODIFY COLUMN `replySource` ENUM('model','guardrail','catalog') NULL;
