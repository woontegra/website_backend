-- Kampanya linkleri: kupon, kuruma özel tıklanabilir link olarak da kullanılabilir. Yalnız yeni kolon ekler.
ALTER TABLE "Coupon" ADD COLUMN "campaignType" TEXT;
ALTER TABLE "Coupon" ADD COLUMN "institutionName" TEXT;
