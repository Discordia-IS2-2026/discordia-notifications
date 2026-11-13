-- Dispositivos mobile (Expo Push, ADR 0003): la misma tabla que Web Push, con
-- kind = 'expo' y el ExponentPushToken[...] en endpoint (UNIQUE). Las claves de
-- Web Push solo tienen sentido para kind = 'web'. CHECKs a mano: Prisma no los modela.

-- AlterTable
ALTER TABLE "push_subscriptions" DROP CONSTRAINT "push_subscriptions_kind";
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_kind" CHECK ("kind" IN ('web', 'expo'));

ALTER TABLE "push_subscriptions" ALTER COLUMN "p256dh" DROP NOT NULL,
ALTER COLUMN "auth" DROP NOT NULL;
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_web_keys"
  CHECK ("kind" <> 'web' OR ("p256dh" IS NOT NULL AND "auth" IS NOT NULL));

ALTER TABLE "push_subscriptions" ADD COLUMN "platform" TEXT;
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_platform"
  CHECK ("platform" IS NULL OR "platform" IN ('android', 'ios'));
