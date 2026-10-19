-- CreateTable
CREATE TABLE "direct_conversations" (
    "conversation_id" UUID NOT NULL,
    "first_user_id" UUID NOT NULL,
    "second_user_id" UUID NOT NULL,
    "last_message_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "direct_conversations_pkey" PRIMARY KEY ("conversation_id"),
    -- A mano (Prisma no modela CHECK): dos participantes distintos, siempre ordenados.
    CONSTRAINT "direct_conversations_ordered_participants" CHECK ("first_user_id" < "second_user_id")
);

-- CreateTable
CREATE TABLE "direct_read_states" (
    "user_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "last_read_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "direct_read_states_pkey" PRIMARY KEY ("user_id","conversation_id")
);

-- CreateTable
CREATE TABLE "direct_inbox" (
    "recipient_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "sender_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "direct_inbox_pkey" PRIMARY KEY ("recipient_id","message_id")
);

-- CreateIndex
CREATE INDEX "direct_inbox_recipient_id_conversation_id_created_at_idx" ON "direct_inbox"("recipient_id", "conversation_id", "created_at");

