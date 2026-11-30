-- Call center bağlantısı: siparişe 3 boş sütun eklenir. Mevcut veriler değişmez.
ALTER TABLE "Order" ADD COLUMN "callCenterCode" VARCHAR(64);
ALTER TABLE "Order" ADD COLUMN "callCenterSyncedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN "callCenterRefundSyncedAt" TIMESTAMP(3);
