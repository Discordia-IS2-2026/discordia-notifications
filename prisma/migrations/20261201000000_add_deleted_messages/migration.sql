-- message.deleted: borrar las menciones de un mensaje (de todos los mencionados).
CREATE INDEX "mentions_message_id_idx" ON "mentions"("message_id");

-- Lápida de mensajes borrados: un message.created tardío no recrea sus menciones.
CREATE TABLE "deleted_messages" (
    "message_id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "deleted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deleted_messages_pkey" PRIMARY KEY ("message_id")
);

CREATE INDEX "deleted_messages_channel_id_idx" ON "deleted_messages"("channel_id");
