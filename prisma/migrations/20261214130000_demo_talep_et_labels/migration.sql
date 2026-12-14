-- "7 Gün Ücretsiz Dene" düğme yazıları "Demo Talep Et" olur (Müvekkil Kasa ve KoopPlus sayfaları).
-- Önce mevcut içeriğin yedeği alınır.
INSERT INTO "PageContent" ("id", "pageKey", "content", "createdAt", "updatedAt")
SELECT md5(random()::text || clock_timestamp()::text), 'productPages__onceki_20261214', "content", now(), now()
FROM "PageContent"
WHERE "pageKey" = 'productPages'
ON CONFLICT ("pageKey") DO NOTHING;

UPDATE "PageContent"
SET "content" = replace("content", '"7 Gün Ücretsiz Dene"', '"Demo Talep Et"'),
    "updatedAt" = now()
WHERE "pageKey" = 'productPages'
  AND position('"7 Gün Ücretsiz Dene"' in "content") > 0;
