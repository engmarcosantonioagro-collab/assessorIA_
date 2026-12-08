-- CreateEnum
CREATE TYPE "OnboardingStep" AS ENUM ('NEW', 'AWAITING_TERMS', 'AWAITING_NAME', 'AWAITING_FIRST_EXPENSE', 'AWAITING_WEEKLY_OPTIN', 'DONE');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "onboardingStep" "OnboardingStep" NOT NULL DEFAULT 'NEW',
ADD COLUMN     "termsAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "termsVersion" TEXT,
ADD COLUMN     "weeklySummaryOptIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "weeklySummaryOptInAt" TIMESTAMP(3);

