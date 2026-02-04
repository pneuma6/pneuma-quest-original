-- CreateTable
CREATE TABLE "PoolQuest" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "requiredPlayers" INTEGER NOT NULL,
    "stakeWei" TEXT NOT NULL,
    "targetWallet" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadline" TIMESTAMP(3) NOT NULL,
    "totalPoolWei" TEXT NOT NULL DEFAULT '0',
    "platformFeeWei" TEXT NOT NULL DEFAULT '0',
    "payoutsDone" BOOLEAN NOT NULL DEFAULT false,
    "refundsDone" BOOLEAN NOT NULL DEFAULT false,
    "payoutTxHashes" TEXT,
    "refundTxHashes" TEXT,
    "feeTxHash" TEXT,

    CONSTRAINT "PoolQuest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolParticipant" (
    "id" TEXT NOT NULL,
    "questId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amountWei" TEXT NOT NULL,
    "depositTxHash" TEXT,
    "paidOut" BOOLEAN NOT NULL DEFAULT false,
    "payoutTxHash" TEXT,
    "payoutWei" TEXT,
    "refunded" BOOLEAN NOT NULL DEFAULT false,
    "refundTxHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "depositedAt" TIMESTAMP(3),

    CONSTRAINT "PoolParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PoolQuest_channelId_idx" ON "PoolQuest"("channelId");

-- CreateIndex
CREATE INDEX "PoolQuest_status_idx" ON "PoolQuest"("status");

-- CreateIndex
CREATE INDEX "PoolParticipant_questId_idx" ON "PoolParticipant"("questId");

-- CreateIndex
CREATE INDEX "PoolParticipant_address_idx" ON "PoolParticipant"("address");

-- CreateIndex
CREATE UNIQUE INDEX "PoolParticipant_questId_address_key" ON "PoolParticipant"("questId", "address");

-- CreateIndex
CREATE UNIQUE INDEX "PoolParticipant_questId_userId_key" ON "PoolParticipant"("questId", "userId");

-- AddForeignKey
ALTER TABLE "PoolParticipant" ADD CONSTRAINT "PoolParticipant_questId_fkey" FOREIGN KEY ("questId") REFERENCES "PoolQuest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
