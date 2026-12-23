-- E-posta takibi: açılma, tıklama ve doküman indirme. Yalnız yeni kolon ve tablo ekler.
ALTER TABLE "EmailCampaign" ADD COLUMN "documents" TEXT;

ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "token" TEXT;
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "openedAt" TIMESTAMP(3);
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "openCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "clickedAt" TIMESTAMP(3);
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "clickCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "downloadedAt" TIMESTAMP(3);
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "downloadCount" INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX "EmailCampaignRecipient_token_key" ON "EmailCampaignRecipient"("token");

CREATE TABLE "EmailTrackingEvent" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "target" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailTrackingEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EmailTrackingEvent_campaignId_type_idx" ON "EmailTrackingEvent"("campaignId", "type");
