-- Demo talepleri call center programına gönderilmek üzere burada bekler.
CREATE TABLE "CallCenterDemoOutbox" (
    "id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "CallCenterDemoOutbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CallCenterDemoOutbox_sentAt_createdAt_idx" ON "CallCenterDemoOutbox"("sentAt", "createdAt");
