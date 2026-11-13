-- Preferencias de notificación por canal o servidor (#64 silenciar, #65 nivel; ADR 0005).
-- Una fila solo existe si cambia algo: level NULL (heredar) y muted false se borra.
-- server_id también en las filas de canal: autorización, limpieza y lectura de canal +
-- servidor en una sola consulta. CHECKs a mano: Prisma no los modela.

-- CreateTable
CREATE TABLE "notification_settings" (
    "user_id" UUID NOT NULL,
    "scope_type" TEXT NOT NULL,
    "scope_id" UUID NOT NULL,
    "server_id" UUID NOT NULL,
    "level" TEXT,
    "muted" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_settings_pkey" PRIMARY KEY ("user_id", "scope_type", "scope_id"),
    CONSTRAINT "notification_settings_scope_type" CHECK ("scope_type" IN ('server', 'channel')),
    CONSTRAINT "notification_settings_level" CHECK ("level" IS NULL OR "level" IN ('all', 'mentions', 'none')),
    CONSTRAINT "notification_settings_server_scope" CHECK ("scope_type" <> 'server' OR "scope_id" = "server_id"),
    CONSTRAINT "notification_settings_not_empty" CHECK ("level" IS NOT NULL OR "muted")
);

-- CreateIndex
CREATE INDEX "notification_settings_user_id_server_id_idx" ON "notification_settings"("user_id", "server_id");

-- CreateIndex
CREATE INDEX "notification_settings_server_id_idx" ON "notification_settings"("server_id");

-- CreateIndex
CREATE INDEX "notification_settings_scope_type_scope_id_idx" ON "notification_settings"("scope_type", "scope_id");
