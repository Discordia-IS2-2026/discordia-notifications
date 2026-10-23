-- CreateIndex
CREATE INDEX "direct_inbox_recipient_id_created_at_message_id_idx" ON "direct_inbox"("recipient_id", "created_at" DESC, "message_id" DESC);

-- CreateIndex
CREATE INDEX "mentions_user_id_created_at_message_id_idx" ON "mentions"("user_id", "created_at" DESC, "message_id" DESC);

