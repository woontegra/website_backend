-- Sitedeki ziyaretçi sayımı: ham IP saklanmaz, günlük değişen tek yönlü özet (hash) tutulur.
CREATE TABLE "SiteVisit" (
    "id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "visitorHash" TEXT NOT NULL,
    "pageViews" INTEGER NOT NULL DEFAULT 1,
    "lastPath" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SiteVisit_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SiteVisit_day_visitorHash_key" ON "SiteVisit"("day", "visitorHash");
CREATE INDEX "SiteVisit_lastSeenAt_idx" ON "SiteVisit"("lastSeenAt");
