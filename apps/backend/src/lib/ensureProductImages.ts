import { prisma } from './prisma';

let ensured: Promise<void> | null = null;

export function ensureProductImagesTable(): Promise<void> {
  if (!ensured) ensured = doEnsure().catch((err) => {
    // Allow retry on next cold start/request if it failed.
    ensured = null;
    throw err;
  });
  return ensured;
}

async function doEnsure() {
  const url = process.env.DATABASE_URL || '';
  if (!url.startsWith('postgres://') && !url.startsWith('postgresql://')) return;

  // Idempotent additive bootstrap for environments where migration couldn't run.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ProductImage" (
      "id" TEXT NOT NULL,
      "productId" TEXT NOT NULL,
      "url" TEXT NOT NULL,
      "altText" TEXT,
      "sortOrder" INTEGER NOT NULL DEFAULT 0,
      "isPrimary" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "ProductImage_pkey" PRIMARY KEY ("id")
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ProductImage_productId_idx" ON "ProductImage"("productId")`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ProductImage_productId_sortOrder_idx" ON "ProductImage"("productId", "sortOrder")`);
  await prisma.$executeRawUnsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ProductImage_productId_fkey'
      ) THEN
        ALTER TABLE "ProductImage"
          ADD CONSTRAINT "ProductImage_productId_fkey"
          FOREIGN KEY ("productId") REFERENCES "Product"("id")
          ON DELETE CASCADE ON UPDATE CASCADE;
      END IF;
    END $$;
  `);
}
