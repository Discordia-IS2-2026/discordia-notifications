-- CreateTable
CREATE TABLE "server_updates" (
    "server_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "server_updates_pkey" PRIMARY KEY ("server_id")
);
