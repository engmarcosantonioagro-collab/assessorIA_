-- CreateEnum
CREATE TYPE "ExpenseCategory" AS ENUM ('ALIMENTACAO', 'MERCADO', 'TRANSPORTE', 'MORADIA', 'CONTAS', 'SAUDE', 'EDUCACAO', 'LAZER', 'VESTUARIO', 'ASSINATURAS', 'CUIDADOS_PESSOAIS', 'PETS', 'VIAGEM', 'PRESENTES', 'IMPOSTOS_TAXAS', 'OUTROS');

-- CreateEnum
CREATE TYPE "IncomeCategory" AS ENUM ('SALARIO', 'FREELA', 'VENDAS', 'RENDIMENTOS', 'REEMBOLSO', 'PRESENTE', 'OUTROS');

-- CreateEnum
CREATE TYPE "EntrySource" AS ENUM ('TEXT', 'AUDIO', 'IMAGE', 'STATEMENT', 'WEB', 'RECURRING');

-- CreateTable
CREATE TABLE "expenses" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "category" "ExpenseCategory" NOT NULL,
    "description" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "source" "EntrySource" NOT NULL DEFAULT 'TEXT',
    "private" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "expenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incomes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "category" "IncomeCategory" NOT NULL,
    "description" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "source" "EntrySource" NOT NULL DEFAULT 'TEXT',
    "private" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "incomes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "expenses_userId_paidAt_idx" ON "expenses"("userId", "paidAt");

-- CreateIndex
CREATE INDEX "incomes_userId_receivedAt_idx" ON "incomes"("userId", "receivedAt");

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incomes" ADD CONSTRAINT "incomes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

