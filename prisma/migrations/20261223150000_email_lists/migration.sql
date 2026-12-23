-- Mail merkezi: kendi alıcı listeleri (barolar, muhasebeciler, odalar...). Yalnız yeni tablo ve kolon ekler.
CREATE TABLE "EmailList" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailList_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "EmailListMember" (
    "id" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "organization" TEXT,
    "city" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailListMember_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EmailListMember_listId_email_key" ON "EmailListMember"("listId", "email");

ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "organization" TEXT;
