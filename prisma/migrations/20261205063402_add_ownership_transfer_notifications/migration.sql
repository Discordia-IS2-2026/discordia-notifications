-- Avisos de transferencia de propiedad (ver el modelo en schema.prisma). CHECKs y
-- el índice parcial, a mano: Prisma no los modela.
-- CreateTable
CREATE TABLE "ownership_transfer_notifications" (
    "user_id" UUID NOT NULL,
    "transfer_id" UUID NOT NULL,
    "server_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "resolved_at" TIMESTAMPTZ(6),
    "read_at" TIMESTAMPTZ(6),

    CONSTRAINT "ownership_transfer_notifications_pkey" PRIMARY KEY ("user_id","transfer_id"),
    CONSTRAINT "ownership_transfer_notifications_kind" CHECK ("kind" IN ('request', 'accepted', 'rejected')),
    CONSTRAINT "ownership_transfer_notifications_status" CHECK ("status" IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED')),
    -- Un resultado al dueño solo existe con su estado final.
    CONSTRAINT "ownership_transfer_notifications_result_status" CHECK (
        "kind" = 'request'
        OR ("kind" = 'accepted' AND "status" = 'ACCEPTED')
        OR ("kind" = 'rejected' AND "status" = 'REJECTED')
    ),
    CONSTRAINT "ownership_transfer_notifications_resolved" CHECK (("status" = 'PENDING') = ("resolved_at" IS NULL))
);

-- CreateIndex
CREATE INDEX "ownership_transfer_notifications_user_id_created_at_transfe_idx" ON "ownership_transfer_notifications"("user_id", "created_at" DESC, "transfer_id" DESC);

-- CreateIndex
CREATE INDEX "ownership_transfer_notifications_transfer_id_idx" ON "ownership_transfer_notifications"("transfer_id");

-- CreateIndex
CREATE INDEX "ownership_transfer_notifications_server_id_idx" ON "ownership_transfer_notifications"("server_id");

-- Solicitudes entrantes pendientes de un usuario: el conteo del push.
CREATE INDEX "ownership_transfer_notifications_pending_idx" ON "ownership_transfer_notifications"("user_id")
    WHERE "kind" = 'request' AND "status" = 'PENDING';
