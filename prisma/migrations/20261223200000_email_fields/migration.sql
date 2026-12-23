-- Mail merkezi: alıcıya özel alanlar (ör. deneme hesabı giriş bilgileri). Gönderimden sonra silinir.
ALTER TABLE "EmailListMember" ADD COLUMN "fields" TEXT;
ALTER TABLE "EmailCampaignRecipient" ADD COLUMN "fields" TEXT;
