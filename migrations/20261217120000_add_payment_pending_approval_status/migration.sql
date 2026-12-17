-- AlterEnum
ALTER TYPE "payment_status" ADD VALUE 'pending_approval';

-- CreateIndex
CREATE INDEX "payments_status_idx" ON "payments"("status");
