-- CreateEnum
CREATE TYPE "RecurringStatus" AS ENUM ('ACTIVE', 'IGNORED', 'STOPPED');

-- CreateTable
CREATE TABLE "recurrings" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "normDesc" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" "ExpenseCategory" NOT NULL,
    "periodDays" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "lastAmountCents" INTEGER NOT NULL,
    "occurrences" INTEGER NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "nextAt" TIMESTAMP(3) NOT NULL,
    "status" "RecurringStatus" NOT NULL DEFAULT 'ACTIVE',
    "previousAmountCents" INTEGER,
    "priceChangedAt" TIMESTAMP(3),
    "priceChangeNotifiedAt" TIMESTAMP(3),
    "reminderSentFor" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recurrings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "recurrings_status_nextAt_idx" ON "recurrings"("status", "nextAt");

-- CreateIndex
CREATE UNIQUE INDEX "recurrings_userId_normDesc_key" ON "recurrings"("userId", "normDesc");

-- AddForeignKey
ALTER TABLE "recurrings" ADD CONSTRAINT "recurrings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

