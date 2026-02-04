-- CreateTable
CREATE TABLE "ProcessedTx" (
    "txHash" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fromAddress" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "valueWei" TEXT NOT NULL,
    "blockNumber" BIGINT NOT NULL,

    CONSTRAINT "ProcessedTx_pkey" PRIMARY KEY ("txHash")
);

-- CreateIndex
CREATE INDEX "ProcessedTx_fromAddress_idx" ON "ProcessedTx"("fromAddress");
