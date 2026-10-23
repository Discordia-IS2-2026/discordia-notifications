-- CreateTable
CREATE TABLE "server_suspensions" (
    "server_id" UUID NOT NULL,
    "suspended" BOOLEAN NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "server_suspensions_pkey" PRIMARY KEY ("server_id")
);
