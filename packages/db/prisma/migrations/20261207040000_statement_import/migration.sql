-- CreateEnum
CREATE TYPE "EntryKind" AS ENUM ('EXPENSE', 'INCOME');

-- AlterTable
ALTER TABLE "expenses" ADD COLUMN     "externalId" TEXT,
ADD COLUMN     "importHash" TEXT;

-- AlterTable
ALTER TABLE "incomes" ADD COLUMN     "externalId" TEXT,
ADD COLUMN     "importHash" TEXT;

-- CreateTable
CREATE TABLE "category_cache" (
    "userId" TEXT NOT NULL,
    "kind" "EntryKind" NOT NULL,
    "normDesc" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "category_cache_pkey" PRIMARY KEY ("userId","kind","normDesc")
);

-- CreateIndex
CREATE UNIQUE INDEX "expenses_userId_externalId_key" ON "expenses"("userId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "expenses_userId_importHash_key" ON "expenses"("userId", "importHash");

-- CreateIndex
CREATE UNIQUE INDEX "incomes_userId_externalId_key" ON "incomes"("userId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "incomes_userId_importHash_key" ON "incomes"("userId", "importHash");

-- AddForeignKey
ALTER TABLE "category_cache" ADD CONSTRAINT "category_cache_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

