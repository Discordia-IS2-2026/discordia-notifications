-- CreateTable
CREATE TABLE "server_memberships" (
    "user_id" UUID NOT NULL,
    "server_id" UUID NOT NULL,
    "joined_at" TIMESTAMPTZ(6),
    "left_at" TIMESTAMPTZ(6),
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "server_memberships_pkey" PRIMARY KEY ("user_id","server_id")
);

-- CreateTable
CREATE TABLE "deleted_servers" (
    "server_id" UUID NOT NULL,
    "deleted_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "deleted_servers_pkey" PRIMARY KEY ("server_id")
);

-- CreateTable
CREATE TABLE "channels" (
    "channel_id" UUID NOT NULL,
    "server_id" UUID,
    "last_message_id" UUID,
    "last_message_at" TIMESTAMPTZ(6),
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "channels_pkey" PRIMARY KEY ("channel_id")
);

-- CreateTable
CREATE TABLE "read_states" (
    "user_id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "last_read_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "read_states_pkey" PRIMARY KEY ("user_id","channel_id")
);

-- CreateIndex
CREATE INDEX "channels_server_id_idx" ON "channels"("server_id");


-- CreateIndex (a mano: Prisma no soporta índices parciales)
-- Membresías abiertas por servidor: lo usa server.deleted para cerrarlas.
CREATE INDEX "server_memberships_server_id_open_idx" ON "server_memberships"("server_id") WHERE "left_at" IS NULL;
