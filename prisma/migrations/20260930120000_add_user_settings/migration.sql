-- CreateTable
CREATE TABLE "user_settings" (
    "user_id" UUID NOT NULL,
    "read_all_at" TIMESTAMPTZ(6),

    CONSTRAINT "user_settings_pkey" PRIMARY KEY ("user_id")
);

