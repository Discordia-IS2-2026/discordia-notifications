-- CreateTable
CREATE TABLE "mentions" (
    "user_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "server_id" UUID,
    "channel_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "mentions_pkey" PRIMARY KEY ("user_id","message_id")
);

-- CreateIndex
CREATE INDEX "mentions_user_id_channel_id_created_at_idx" ON "mentions"("user_id", "channel_id", "created_at");
