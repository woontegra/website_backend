-- Diğer ürünlerin (KoopPlus vb.) demo taleplerinin panelde listelenmesi için kopyası.
CREATE TABLE "DemoRequest" (
    "id" TEXT NOT NULL,
    "product" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "organization" TEXT,
    "city" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DemoRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DemoRequest_product_createdAt_idx" ON "DemoRequest"("product", "createdAt");
