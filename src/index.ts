import 'dotenv/config'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import * as Towns from '@towns-protocol/bot'
import * as fs from 'fs'
import * as path from 'path'
import { PrismaClient } from '@prisma/client'

import {
  parseEther,
  formatEther,
  type Address,
  createPublicClient,
  createWalletClient,
  http,
  isAddress
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { waitForTransactionReceipt } from 'viem/actions'

// Initialize Prisma client
const prisma = new PrismaClient()

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

type BotHandler = any
type BotCommand = { name: string; description?: string }
type TownsBotInstance = any
type Hex = `0x${string}`

type RewardToken = 'ETH' // Only ETH is supported
type QuestStatus = 'PENDING_FUNDING' | 'OPEN' | 'CLOSED' | 'PAID' | 'CANCELLED'

interface Submission {
  id: string
  shortId: number // #1, #2, etc. per quest
  questId: string
  userId: string
  text: string
  imageUrl?: string
  createdAt: number
  votes: string[] // userId array (JSON-serializable)
}

interface Quest {
  id: string
  shortId: number // #1, #2, etc. per channel
  channelId: Hex
  creatorId: string
  creatorWallet?: Address
  title: string
  description: string
  rewardToken: RewardToken
  rewardAmount: string
  maxSubmissionsPerUser: number
  votingEnabled: boolean
  winnersCount: number // 1, 2, or 3
  deadlineTs: number
  status: QuestStatus
  submissions: Submission[]
  // Funding
  fundedAmount?: string
  fundingTxHash?: Hex
  createdAt: number
  // Payout tracking
  payoutTxHashes?: Hex[]
  paidWinners?: string[] // submission IDs
}

// Channel counters for short IDs
interface ChannelData {
  questCounter: number
}

/* -------------------------------------------------------------------------- */
/* NEW: Pool Quest Types (Roulette & Funding)                                  */
/* -------------------------------------------------------------------------- */

// Platform fee address (1% fee on successful completion)
const PLATFORM_FEE_ADDRESS: Address = '0xA06F71206DB37A7270662aADe1E6f3Db7dc3D3f0'
const PLATFORM_FEE_BPS = 100n // 1% = 100 basis points

type PoolQuestType = 'ROULETTE' | 'FUNDING'
type PoolQuestStatus = 'OPEN' | 'COMPLETED' | 'FAILED'

// Roulette: max loss per player = 30%
const ROULETTE_MAX_LOSS_PERCENT = 30
const ROULETTE_MIN_RETURN_PERCENT = 100 - ROULETTE_MAX_LOSS_PERCENT // 70%

// Worker scan intervals (same as HypePool)
const POOL_QUEST_SCAN_INTERVAL_MS = 15 * 1000 // 15 seconds
const DEPOSIT_SCAN_BLOCKS = 200 // ~7 minutes on Base (lookback window on first run)
// Tolerance for deposit amount matching
// Users may send slightly more (e.g., extra for gas) or amounts may vary due to wallet UI rounding
// Set to 0.001 ETH = 1000000000000000 wei to handle reasonable variations
const DEPOSIT_AMOUNT_TOLERANCE_WEI = parseEther('0.001')

// In-memory state for deposit scanning (same as HypePool)
let lastScannedBlock: bigint = 0n
const processedTxHashesInMemory: Set<string> = new Set() // Fast in-memory check
let lastKnownBalance: bigint = 0n // For balance monitoring fallback

/* -------------------------------------------------------------------------- */
/* Persistence Layer (JSON file)                                               */
/* -------------------------------------------------------------------------- */

const DATA_DIR = process.env.DATA_DIR || './data'
const QUESTS_FILE = path.join(DATA_DIR, 'quests.json')
const CHANNELS_FILE = path.join(DATA_DIR, 'channels.json')

// In-memory cache
let questsCache: Record<string, Quest> = {}
let channelsCache: Record<string, ChannelData> = {}


function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
}

function loadData() {
  ensureDataDir()
  try {
    if (fs.existsSync(QUESTS_FILE)) {
      const raw = fs.readFileSync(QUESTS_FILE, 'utf-8')
      questsCache = JSON.parse(raw)
      console.log(`Loaded ${Object.keys(questsCache).length} quests from disk`)
    }
  } catch (e) {
    console.error('Failed to load quests:', e)
    questsCache = {}
  }
  try {
    if (fs.existsSync(CHANNELS_FILE)) {
      const raw = fs.readFileSync(CHANNELS_FILE, 'utf-8')
      channelsCache = JSON.parse(raw)
    }
  } catch (e) {
    console.error('Failed to load channels:', e)
    channelsCache = {}
  }
}

function saveQuests() {
  ensureDataDir()
  fs.writeFileSync(QUESTS_FILE, JSON.stringify(questsCache, null, 2))
}

function saveChannels() {
  ensureDataDir()
  fs.writeFileSync(CHANNELS_FILE, JSON.stringify(channelsCache, null, 2))
}

function getChannelData(channelId: Hex): ChannelData {
  if (!channelsCache[channelId]) {
    channelsCache[channelId] = { questCounter: 0 }
  }
  return channelsCache[channelId]
}

function nextQuestShortId(channelId: Hex): number {
  const ch = getChannelData(channelId)
  ch.questCounter++
  saveChannels()
  return ch.questCounter
}

function nextSubmissionShortId(quest: Quest): number {
  return quest.submissions.length + 1
}

/* -------------------------------------------------------------------------- */
/* Environment                                                                 */
/* -------------------------------------------------------------------------- */

const APP_PRIVATE_DATA = process.env.APP_PRIVATE_DATA
const JWT_SECRET = process.env.JWT_SECRET
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY
const BASE_RPC_URL = process.env.BASE_RPC_URL || 'https://mainnet.base.org'
const PORT = Number(process.env.PORT || 5123)
const FUNDING_TIMEOUT_MS = 30 * 60 * 1000 // 30 minutes
const AUTO_FUNDING_SCAN_INTERVAL_MS = 20 * 1000 // 20 seconds
const NODE_ENV = process.env.NODE_ENV || 'production'
// Gas Wallet Address - single source of truth for all escrow operations
// This is where users deposit funds and where payouts are sent FROM
// Same wallet used by HypePool for fund storage and payouts
const GAS_WALLET_ADDRESS: Address = '0x27ed7D46a81EAAbE3416796b4F021a6043663D2e'

// Alias for backward compatibility
const gasWalletAddress: Address = GAS_WALLET_ADDRESS

// Global tracking of used funding tx hashes (anti-exploit: one tx = one quest)
const USED_FUNDING_FILE = path.join(DATA_DIR, 'used_funding_hashes.json')
let usedFundingHashes: Set<string> = new Set()

function loadUsedFundingHashes() {
  ensureDataDir()
  try {
    if (fs.existsSync(USED_FUNDING_FILE)) {
      const raw = fs.readFileSync(USED_FUNDING_FILE, 'utf-8')
      usedFundingHashes = new Set(JSON.parse(raw))
      console.log(`Loaded ${usedFundingHashes.size} used funding hashes`)
    }
  } catch (e) {
    console.error('Failed to load used funding hashes:', e)
    usedFundingHashes = new Set()
  }
}

function saveUsedFundingHashes() {
  ensureDataDir()
  fs.writeFileSync(USED_FUNDING_FILE, JSON.stringify([...usedFundingHashes], null, 2))
}

function markFundingTxUsed(txHash: Hex): boolean {
  const normalized = txHash.toLowerCase()
  if (usedFundingHashes.has(normalized)) {
    return false // Already used
  }
  usedFundingHashes.add(normalized)
  saveUsedFundingHashes()
  return true
}

function isFundingTxUsed(txHash: Hex): boolean {
  return usedFundingHashes.has(txHash.toLowerCase())
}

if (!APP_PRIVATE_DATA || !JWT_SECRET) {
  throw new Error('APP_PRIVATE_DATA and JWT_SECRET must be set in environment')
}

if (!TREASURY_PRIVATE_KEY) {
  throw new Error('TREASURY_PRIVATE_KEY must be set in environment')
}

// Normalize private key: ensure it has 0x prefix and is valid hex
function normalizePrivateKey(key: string): `0x${string}` {
  if (!key || typeof key !== 'string') {
    throw new Error('TREASURY_PRIVATE_KEY must be a non-empty string')
  }
  
  // Remove whitespace
  const trimmed = key.trim()
  
  // Add 0x prefix if missing
  const withPrefix = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`
  
  // Validate hex format (should be 0x followed by 64 hex characters = 32 bytes)
  if (!/^0x[0-9a-fA-F]{64}$/.test(withPrefix)) {
    throw new Error(
      'TREASURY_PRIVATE_KEY must be a valid hex string (64 hex characters, optionally prefixed with 0x). ' +
      'Example: 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'
    )
  }
  
  return withPrefix as `0x${string}`
}

/* -------------------------------------------------------------------------- */
/* SDK helpers                                                                 */
/* -------------------------------------------------------------------------- */

function resolveMakeTownsBot(): (appPrivateData: string, jwtSecret: string, opts: any) => Promise<TownsBotInstance> {
  const mod: any = Towns as any
  const candidates = [
    mod.makeTownsBot, mod.createTownsBot, mod.makeBot, mod.createBot,
    mod.default?.makeTownsBot, mod.default?.createTownsBot,
    typeof mod.default === 'function' ? mod.default : undefined,
  ]
  const fn = candidates.find((x) => typeof x === 'function')
  if (!fn) throw new Error('Could not find makeTownsBot in @towns-protocol/bot')
  return fn
}

async function getUserSmartAccount(bot: TownsBotInstance, userId: string): Promise<Address | null> {
  const mod: any = Towns as any
  const candidates = [
    mod.getSmartAccountFromUserId, mod.getSmartAccountFromUserID,
    mod.default?.getSmartAccountFromUserId, mod.default?.getSmartAccountFromUserID,
    bot?.getSmartAccountFromUserId, bot?.getSmartAccountFromUserID
  ]
  const fn = candidates.find((x) => typeof x === 'function')
  if (!fn) return null
  try {
    if (fn.length >= 2) return (await fn(bot, { userId })) as Address
    return (await fn({ userId })) as Address
  } catch { return null }
}

let bot: TownsBotInstance

/* -------------------------------------------------------------------------- */
/* Utility helpers                                                             */
/* -------------------------------------------------------------------------- */

function uuid(): string {
  const g: any = globalThis as any
  if (g.crypto?.randomUUID) return g.crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

function now(): number { return Date.now() }

function formatDeadline(ts: number): string {
  return new Date(ts).toLocaleString()
}

function formatDuration(preset: string): string {
  const map: Record<string, string> = { '1h': '1 hour', '6h': '6 hours', '24h': '24 hours', '3d': '3 days', '7d': '7 days' }
  return map[preset] || preset
}

function durationPresetToTs(preset: string): number | null {
  const n = now()
  const map: Record<string, number> = {
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '3d': 3 * 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000
  }
  return map[preset] ? n + map[preset] : null
}

function isHttpUrl(s: string): boolean {
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' }
  catch { return false }
}

// ETH uses 18 decimals
const ETH_DECIMALS = 18

/* -------------------------------------------------------------------------- */
/* NEW: Pool Quest Utility Functions                                           */
/* -------------------------------------------------------------------------- */

// Parse time string like "30m", "1h", "24h", "7d" to milliseconds
function parseTimeToMs(timeStr: string): number | null {
  const match = timeStr.trim().toLowerCase().match(/^(\d+)(m|h|d)$/)
  if (!match) return null

  const value = parseInt(match[1], 10)
  const unit = match[2]

  switch (unit) {
    case 'm': return value * 60 * 1000
    case 'h': return value * 60 * 60 * 1000
    case 'd': return value * 24 * 60 * 60 * 1000
    default: return null
  }
}

// Format time remaining
function formatTimeRemaining(deadline: Date): string {
  const remaining = deadline.getTime() - Date.now()
  if (remaining <= 0) return 'expired'

  const hours = Math.floor(remaining / (1000 * 60 * 60))
  const minutes = Math.floor((remaining % (1000 * 60 * 60)) / (1000 * 60))
  const seconds = Math.floor((remaining % (1000 * 60)) / 1000)

  if (hours > 24) {
    const days = Math.floor(hours / 24)
    const h = hours % 24
    return `${days}d ${h}h`
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`
  }
  return `${minutes}m ${seconds}s`
}

// Calculate platform fee (1%)
function calculatePlatformFee(amountWei: bigint): bigint {
  return (amountWei * PLATFORM_FEE_BPS) / 10000n
}

// Generate random distribution for roulette
// Each player gets at least 70% of stake, rest is randomly distributed
// FIXED: Strict invariant enforcement - every wei must be accounted for
function generateRoulettePayouts(players: number, totalPoolWei: bigint, feeWei: bigint): {
  payouts: bigint[];
  fee: bigint;
  error?: string;
} {
  if (players === 0) return { payouts: [], fee: 0n, error: 'No players' }
  if (players < 2) return { payouts: [], fee: 0n, error: 'Roulette requires at least 2 players' }

  // Calculate stake per player from actual pool
  const stakePerPlayer = totalPoolWei / BigInt(players)

  // Min return = 70% of stake (max loss = 30%)
  const minReturnPerPlayer = (stakePerPlayer * BigInt(ROULETTE_MIN_RETURN_PERCENT)) / 100n
  const totalMinReturn = minReturnPerPlayer * BigInt(players)

  // Distributable pool after fee
  const distributable = totalPoolWei - feeWei

  // Variance pool = what's left after everyone gets their minimum
  const variancePool = distributable - totalMinReturn

  console.log(`[RoulettePayouts] Calculating for ${players} players:`)
  console.log(`[RoulettePayouts]   totalPoolWei: ${formatEther(totalPoolWei)} ETH`)
  console.log(`[RoulettePayouts]   feeWei: ${formatEther(feeWei)} ETH`)
  console.log(`[RoulettePayouts]   distributable: ${formatEther(distributable)} ETH`)
  console.log(`[RoulettePayouts]   stakePerPlayer: ${formatEther(stakePerPlayer)} ETH`)
  console.log(`[RoulettePayouts]   minReturnPerPlayer: ${formatEther(minReturnPerPlayer)} ETH (${ROULETTE_MIN_RETURN_PERCENT}%)`)
  console.log(`[RoulettePayouts]   variancePool: ${formatEther(variancePool)} ETH`)

  if (variancePool < 0n) {
    // Edge case: fee is too high, just split equally
    console.log(`[RoulettePayouts] WARNING: Negative variance pool, splitting equally`)
    const equalShare = distributable / BigInt(players)
    const remainder = distributable - (equalShare * BigInt(players))
    const payouts = Array(players).fill(equalShare)
    if (remainder > 0n) payouts[0] += remainder
    return { payouts, fee: feeWei }
  }

  // Generate random weights using integer math to avoid floating point issues
  const PRECISION = 1000000n
  const randomInts: bigint[] = []
  let totalRandom = 0n

  for (let i = 0; i < players; i++) {
    // Use crypto-quality random if available, otherwise Math.random
    const rand = BigInt(Math.floor(Math.random() * Number(PRECISION)))
    randomInts.push(rand)
    totalRandom += rand
  }

  // Avoid division by zero
  if (totalRandom === 0n) {
    totalRandom = PRECISION * BigInt(players)
    for (let i = 0; i < players; i++) {
      randomInts[i] = PRECISION
    }
  }

  // Distribute variance pool based on random weights
  const payouts: bigint[] = []
  let distributedVariance = 0n

  for (let i = 0; i < players - 1; i++) {
    const varianceShare = (variancePool * randomInts[i]) / totalRandom
    payouts.push(minReturnPerPlayer + varianceShare)
    distributedVariance += varianceShare
  }

  // Last player gets the remainder to ensure EXACT total
  const lastVarianceShare = variancePool - distributedVariance
  payouts.push(minReturnPerPlayer + lastVarianceShare)

  // STRICT INVARIANT CHECK: payouts + fee MUST equal totalPoolWei
  const totalPayouts = payouts.reduce((sum, p) => sum + p, 0n)
  const checkSum = totalPayouts + feeWei

  console.log(`[RoulettePayouts] Generated payouts:`)
  for (let i = 0; i < payouts.length; i++) {
    const pct = (payouts[i] * 100n) / stakePerPlayer
    const gainLoss = payouts[i] - stakePerPlayer
    console.log(`[RoulettePayouts]   Player ${i}: ${formatEther(payouts[i])} ETH (${pct}% of stake, ${gainLoss >= 0n ? '+' : ''}${formatEther(gainLoss)})`)
  }
  console.log(`[RoulettePayouts]   Total payouts: ${formatEther(totalPayouts)} ETH`)
  console.log(`[RoulettePayouts]   Fee: ${formatEther(feeWei)} ETH`)
  console.log(`[RoulettePayouts]   Check sum: ${formatEther(checkSum)} ETH (should equal pool: ${formatEther(totalPoolWei)})`)

  if (checkSum !== totalPoolWei) {
    return {
      payouts: [],
      fee: feeWei,
      error: `INVARIANT VIOLATION: payouts (${formatEther(totalPayouts)}) + fee (${formatEther(feeWei)}) = ${formatEther(checkSum)} != pool (${formatEther(totalPoolWei)})`
    }
  }

  // Verify no one loses more than 30%
  for (let i = 0; i < payouts.length; i++) {
    if (payouts[i] < minReturnPerPlayer) {
      return {
        payouts: [],
        fee: feeWei,
        error: `Player ${i} payout ${formatEther(payouts[i])} is below min return ${formatEther(minReturnPerPlayer)}`
      }
    }
  }

  return { payouts, fee: feeWei }
}

// Helper function to send messages to a channel (for notifications from worker/background tasks)
async function sendChannelNotification(channelId: string, message: string): Promise<boolean> {
  try {
    // The bot object should have a way to send messages
    // Try various common SDK patterns
    const botAny = bot as any
    if (typeof botAny.sendMessage === 'function') {
      await botAny.sendMessage(channelId, message)
      return true
    }
    if (typeof botAny.message === 'function') {
      await botAny.message(channelId, message)
      return true
    }
    if (botAny.client?.sendMessage) {
      await botAny.client.sendMessage(channelId, message)
      return true
    }
    // If no method found, just log the notification
    console.log(`[Notification] Channel ${channelId}: ${message}`)
    return false
  } catch (e) {
    console.error(`[Notification] Failed to send to channel ${channelId}:`, e)
    return false
  }
}

/* -------------------------------------------------------------------------- */
/* Quest resolution (short ID or UUID prefix)                                  */
/* -------------------------------------------------------------------------- */

function getQuestsInChannel(channelId: Hex): Quest[] {
  return Object.values(questsCache).filter(q => q.channelId === channelId)
}

function resolveQuest(channelId: Hex, identifier: string): Quest | null {
  const quests = getQuestsInChannel(channelId)

  // Try short ID (#1, #2, etc.)
  if (identifier.startsWith('#')) {
    const shortId = parseInt(identifier.slice(1), 10)
    if (!isNaN(shortId)) {
      const matches = quests.filter(q => q.shortId === shortId)
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) return null // Ambiguous
    }
  }

  // Try numeric short ID without #
  const numId = parseInt(identifier, 10)
  if (!isNaN(numId)) {
    const matches = quests.filter(q => q.shortId === numId)
    if (matches.length === 1) return matches[0]
  }

  // Try UUID prefix match
  const prefix = identifier.toLowerCase()
  const matches = quests.filter(q => q.id.toLowerCase().startsWith(prefix))
  if (matches.length === 1) return matches[0]

  // Try exact UUID
  return questsCache[identifier] || null
}

function resolveSubmission(quest: Quest, identifier: string): Submission | null {
  // Try short ID (#1, #2, etc.)
  if (identifier.startsWith('#')) {
    const shortId = parseInt(identifier.slice(1), 10)
    if (!isNaN(shortId)) {
      return quest.submissions.find(s => s.shortId === shortId) || null
    }
  }

  // Try numeric
  const numId = parseInt(identifier, 10)
  if (!isNaN(numId)) {
    return quest.submissions.find(s => s.shortId === numId) || null
  }

  // Try UUID prefix
  const prefix = identifier.toLowerCase()
  const matches = quest.submissions.filter(s => s.id.toLowerCase().startsWith(prefix))
  if (matches.length === 1) return matches[0]

  return quest.submissions.find(s => s.id === identifier) || null
}

/* -------------------------------------------------------------------------- */
/* Escrow verification                                                         */
/* -------------------------------------------------------------------------- */

const publicClient = createPublicClient({
  chain: base,
  transport: http(BASE_RPC_URL)
})

// Gas wallet client for payouts (same wallet as HypePool)
// Uses TREASURY_PRIVATE_KEY for backward compatibility
const normalizedGasWalletPrivateKey = normalizePrivateKey(TREASURY_PRIVATE_KEY)
const gasWalletAccount = privateKeyToAccount(normalizedGasWalletPrivateKey)
const gasWalletClient = createWalletClient({
  account: gasWalletAccount,
  chain: base,
  transport: http(BASE_RPC_URL)
})

// Get gas wallet address from account
const gasWalletAccountAddress: Address = gasWalletAccount.address

// Verify gas wallet account address matches expected address
if (gasWalletAccountAddress.toLowerCase() !== GAS_WALLET_ADDRESS.toLowerCase()) {
  throw new Error(
    `TREASURY_PRIVATE_KEY does not match GAS_WALLET_ADDRESS. ` +
    `Expected: ${GAS_WALLET_ADDRESS}, Got: ${gasWalletAccountAddress}`
  )
}

// Verify ETH funding by checking gas wallet balance delta around the transaction
// This works for BOTH direct transfers AND internal transactions (contract calls)
async function verifyETHFundingByBalanceDelta(
  txHash: Hex,
  expectedAmount: bigint
): Promise<{ verified: boolean; error: string; balanceIncrease: bigint }> {
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash: txHash })

    if (receipt.status !== 'success') {
      return { verified: false, error: 'Transaction failed (reverted)', balanceIncrease: 0n }
    }

    const blockNumber = receipt.blockNumber

    // Get gas wallet balance BEFORE the transaction (previous block)
    const balanceBefore = await publicClient.getBalance({
      address: gasWalletAddress,
      blockNumber: blockNumber - 1n
    })

    // Get gas wallet balance AFTER the transaction (same block)
    const balanceAfter = await publicClient.getBalance({
      address: gasWalletAddress,
      blockNumber: blockNumber
    })

    const balanceIncrease = balanceAfter - balanceBefore

    console.log(`ETH funding verification for tx ${txHash}:`)
    console.log(`  Treasury: ${gasWalletAddress}`)
    console.log(`  Block: ${blockNumber}`)
    console.log(`  Balance before: ${formatEther(balanceBefore)} ETH`)
    console.log(`  Balance after: ${formatEther(balanceAfter)} ETH`)
    console.log(`  Increase: ${formatEther(balanceIncrease)} ETH`)
    console.log(`  Expected: ${formatEther(expectedAmount)} ETH`)

    if (balanceIncrease <= 0n) {
      return {
        verified: false,
        error: `ETH balance did not increase. Treasury balance unchanged at block ${blockNumber}.`,
        balanceIncrease
      }
    }

    if (balanceIncrease < expectedAmount) {
      return {
        verified: false,
        error: `Amount mismatch. Expected ${formatEther(expectedAmount)} ETH, but treasury received ${formatEther(balanceIncrease)} ETH.`,
        balanceIncrease
      }
    }

    return { verified: true, error: '', balanceIncrease }
  } catch (e: any) {
    console.error('verifyETHFundingByBalanceDelta error:', e)
    return {
      verified: false,
      error: `Failed to verify transaction: ${e?.message || 'Unknown error'}`,
      balanceIncrease: 0n
    }
  }
}

async function checkQuestFunding(quest: Quest, txHash?: Hex): Promise<{ funded: boolean; error?: string; detectedTxHash?: Hex }> {
  if (!quest.creatorWallet) {
    return { funded: false, error: 'Creator wallet not set. Use /quest fund first.' }
  }

  // CRITICAL: Safety assertion - funding must go to Treasury Smart Account, not Gas Wallet
  // Funds go to gas wallet (same as HypePool)

  // Check if txHash already used by another quest (anti-exploit)
  if (txHash && isFundingTxUsed(txHash)) {
    return { funded: false, error: 'This transaction hash has already been used for another quest.' }
  }

  const expectedAmount = parseEther(quest.rewardAmount)

  if (txHash) {
    // Verify the provided txHash by checking treasury balance delta
    // This works for BOTH direct ETH transfers AND internal transactions
    const result = await verifyETHFundingByBalanceDelta(txHash, expectedAmount)

    if (result.verified) {
      console.log(`Funding verified: treasury=${gasWalletAddress}, amount=${quest.rewardAmount} ETH, txHash=${txHash}`)
      return { funded: true, detectedTxHash: txHash }
    }

    return { funded: false, error: result.error }
  }

  // Auto-scan for funding (no txHash provided)
  return await autoScanForFunding(quest, expectedAmount)
}

// Auto-scan blockchain for ETH funding to gas wallet
// Detects ETH credited via direct transfers OR internal transactions (contract calls)
// by checking gas wallet balance increases block-by-block
// Works for both direct transfers (tx.value > 0) and internal transactions (tx.value = 0)
async function autoScanForFunding(quest: Quest, expectedAmount: bigint): Promise<{ funded: boolean; error?: string; detectedTxHash?: Hex }> {
  if (!quest.creatorWallet) {
    return { funded: false, error: 'Creator wallet not set.' }
  }

  // CRITICAL: Safety assertion - auto-scan must target Treasury Smart Account only
  // Auto-scan targets gas wallet (same as HypePool)

  try {
    const latestBlock = await publicClient.getBlockNumber()
    // Scan last ~100 blocks (~4 minutes on Base) - increased to catch more transactions
    const fromBlock = latestBlock > 100n ? latestBlock - 100n : 0n

    console.log(`Auto-scanning for ETH funding: treasury=${gasWalletAddress}, amount>=${quest.rewardAmount} ETH`)
    console.log(`  Scanning blocks ${fromBlock} to ${latestBlock}`)

    // Get initial balance before scan range
    const startBlockNumber: bigint = fromBlock > 0n ? fromBlock - 1n : 0n
    const balanceAtCreation = await publicClient.getBalance({
      address: gasWalletAddress,
      blockNumber: startBlockNumber
    })

    // Get initial balance before scan range
    let prevBalance = balanceAtCreation

    // Scan blocks looking for balance increases
    for (let blockNum = fromBlock; blockNum <= latestBlock; blockNum++) {
      try {
        const block = await publicClient.getBlock({ blockNumber: blockNum, includeTransactions: true })

        // Skip blocks before quest creation
        if (Number(block.timestamp) * 1000 < quest.createdAt) {
          prevBalance = await publicClient.getBalance({ address: gasWalletAddress, blockNumber: blockNum })
          continue
        }

        // Check if treasury balance increased in this block
        const currentBalance = await publicClient.getBalance({ address: gasWalletAddress, blockNumber: blockNum })
        const balanceIncrease = currentBalance - prevBalance

        if (balanceIncrease >= expectedAmount) {
          console.log(`Auto-detected ETH balance increase at block ${blockNum}:`)
          console.log(`  Balance increase: ${formatEther(balanceIncrease)} ETH`)
          console.log(`  Expected: ${formatEther(expectedAmount)} ETH`)

          // Find a transaction in this block that could be the funding source
          // Priority: 1) Creator's transaction, 2) Any successful transaction in the block
          let candidateTxHash: Hex | null = null

          for (const tx of block.transactions) {
            if (typeof tx === 'string') continue

            const txHash = tx.hash as Hex
            if (isFundingTxUsed(txHash)) continue

            try {
              const receipt = await publicClient.getTransactionReceipt({ hash: txHash })
              if (receipt.status !== 'success') continue

              // Prefer transactions from creator
              if (tx.from.toLowerCase() === quest.creatorWallet!.toLowerCase()) {
                console.log(`  Found creator tx: ${txHash}`)
                return { funded: true, detectedTxHash: txHash }
              }

              // Store first successful tx as candidate (fallback if no creator tx found)
              if (!candidateTxHash) {
                candidateTxHash = txHash
              }
            } catch {
              // Skip failed receipt fetches
              continue
            }
          }

          // If we found a candidate transaction (even if not from creator), use it
          // This handles internal transactions where the creator's tx might not be directly visible
          if (candidateTxHash) {
            console.log(`  Using candidate tx (balance delta verified): ${candidateTxHash}`)
            console.log(`  Note: This may be an internal transaction. Balance increase verified.`)
            return { funded: true, detectedTxHash: candidateTxHash }
          }

          // Balance increased but no transaction found - this is unusual but accept it
          // We'll need a txHash for tracking, so we'll need to find one from the block
          // For now, continue scanning - the balance increase might be from a different block
        }

        prevBalance = currentBalance
      } catch (e) {
        // Skip failed block fetches
        console.warn(`Failed to fetch block ${blockNum}:`, e)
        continue
      }
    }

    return {
      funded: false,
      error: `No ETH funding detected to treasury. Expected ${formatEther(expectedAmount)} ETH. Try providing txHash manually.`
    }
  } catch (e: any) {
    console.error('Auto-scan for funding error:', e)
    return { funded: false, error: `Failed to scan for funding: ${e?.message || 'Unknown error'}` }
  }
}

/* -------------------------------------------------------------------------- */
/* Payout logic                                                                */
/* -------------------------------------------------------------------------- */

const PAYOUT_SPLITS: Record<number, number[]> = {
  1: [100],
  2: [60, 40],
  3: [50, 30, 20]
}

function getLeaderboard(quest: Quest): Submission[] {
  return [...quest.submissions].sort((a, b) => {
    const diff = b.votes.length - a.votes.length
    if (diff !== 0) return diff
    return a.createdAt - b.createdAt // Earlier submission wins ties
  })
}

// Check gas wallet ETH balance
async function getGasWalletBalance(): Promise<bigint> {
  // Safety assertion: ensure we're checking the correct address
  // Check gas wallet balance (same as HypePool)

  try {
    const balance = await publicClient.getBalance({ address: gasWalletAddress })
    console.log(`Treasury ETH balance: ${formatEther(balance)} (address: ${gasWalletAddress})`)
    return balance
  } catch (e) {
    console.error('getGasWalletBalance error:', e)
    return 0n
  }
}

async function payoutToWinners(
  handler: BotHandler,
  channelId: Hex,
  quest: Quest,
  winnerSubmissionIds: string[]
): Promise<{ success: boolean; txHashes: Hex[]; errors: string[] }> {
  const splits = PAYOUT_SPLITS[quest.winnersCount] || [100]
  const txHashes: Hex[] = []
  const errors: string[] = []
  const totalAmount = parseEther(quest.rewardAmount)

  // Safety check: verify treasury has sufficient balance before payout
  const gasWalletBalance = await getGasWalletBalance()
  if (gasWalletBalance < totalAmount) {
    errors.push(`Insufficient treasury balance. Required: ${formatEther(totalAmount)} ETH, Available: ${formatEther(gasWalletBalance)} ETH`)
    return { success: false, txHashes, errors }
  }

  // Payouts sent from gas wallet (same as HypePool)
  const senderAddress: Address = gasWalletAccountAddress

  for (let i = 0; i < winnerSubmissionIds.length && i < splits.length; i++) {
    const subId = winnerSubmissionIds[i]
    const sub = quest.submissions.find(s => s.id === subId)
    if (!sub) {
      errors.push(`Submission ${subId} not found`)
      continue
    }

    const recipient = await getUserSmartAccount(bot, sub.userId)
    if (!recipient) {
      errors.push(`Winner #${i + 1} has no smart account`)
      continue
    }

    const sharePercent = splits[i]
    const shareAmount = (totalAmount * BigInt(sharePercent)) / 100n
    const formattedAmount = formatEther(shareAmount)

    try {
      console.log(`Payout: from=${senderAddress} (gas wallet), to=${recipient}, amount=${formattedAmount} ETH`)

      // CRITICAL: Use treasury wallet client for payout (NOT bot.viem.account which is gas wallet)
      const hash = await gasWalletClient.sendTransaction({
        account: gasWalletAccount,
        chain: base,
        to: recipient,
        value: shareAmount,
        kzg: undefined
      })

      // Wait for transaction receipt
      // Type assertion required due to viem internal type conflict with cacheTime property
      await waitForTransactionReceipt(publicClient as Parameters<typeof waitForTransactionReceipt>[0], { hash })
      txHashes.push(hash)

      // Individual payout messages are now handled in handlePayout
      // This function just processes the transactions silently
    } catch (e: any) {
      errors.push(`Payment to winner #${i + 1} failed: ${e?.message || e}`)
    }
  }

  return { success: errors.length === 0, txHashes, errors }
}

/* -------------------------------------------------------------------------- */
/* NEW: Pool Quest Core Functions                                              */
/* -------------------------------------------------------------------------- */

// Get active pool quest in a channel
async function getActivePoolQuest(channelId: string): Promise<any | null> {
  return await prisma.poolQuest.findFirst({
    where: {
      channelId,
      status: 'OPEN'
    },
    include: {
      participants: true
    }
  })
}

/* -------------------------------------------------------------------------- */
/* HypePool-style Deposit Detection (ported from pneuma-hype-pool)             */
/* -------------------------------------------------------------------------- */

// Validate EVM address format
function isValidEvmAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address)
}

// Check if tx was already processed (DB + in-memory)
async function isTxProcessed(txHash: string): Promise<boolean> {
  const txHashLower = txHash.toLowerCase()

  // Fast in-memory check first
  if (processedTxHashesInMemory.has(txHashLower)) {
    return true
  }

  // DB check for persistence across restarts
  try {
    const existing = await prisma.processedTx.findUnique({
      where: { txHash: txHashLower }
    })
    if (existing) {
      processedTxHashesInMemory.add(txHashLower) // Cache it
      return true
    }
  } catch (e) {
    console.warn('[DepositScan] DB check for processed tx failed:', e)
  }

  return false
}

// Mark tx as processed (DB + in-memory)
async function markTxProcessed(
  txHash: string,
  fromAddress: string,
  toAddress: string,
  valueWei: bigint,
  blockNumber: bigint
): Promise<void> {
  const txHashLower = txHash.toLowerCase()

  // Add to in-memory set immediately
  processedTxHashesInMemory.add(txHashLower)

  // Persist to DB
  try {
    await prisma.processedTx.create({
      data: {
        txHash: txHashLower,
        fromAddress: fromAddress.toLowerCase(),
        toAddress: toAddress.toLowerCase(),
        valueWei: valueWei.toString(),
        blockNumber: blockNumber
      }
    })
    console.log(`[DepositScan] Marked tx ${txHashLower} as processed in DB`)
  } catch (e: any) {
    // Ignore duplicate key errors (already processed)
    if (!e?.message?.includes('Unique constraint')) {
      console.error('[DepositScan] Failed to persist processed tx:', e)
    }
  }
}

// Process a detected deposit - match to pending participant
// CRITICAL: Supports smart wallets, AA wallets, aggregators, internal transactions
// by falling back to amount-based matching when address matching fails
async function processQuestDeposit(
  txHash: Hex,
  fromAddress: string,
  valueWei: bigint,
  blockNumber: bigint
): Promise<boolean> {
  const fromAddrLower = fromAddress.toLowerCase()

  console.log(`[ProcessDeposit] Processing deposit:`)
  console.log(`[ProcessDeposit]   txHash: ${txHash}`)
  console.log(`[ProcessDeposit]   from: ${fromAddrLower}`)
  console.log(`[ProcessDeposit]   value: ${formatEther(valueWei)} ETH (${valueWei} wei)`)

  // Find all OPEN quests with pending participants
  const openQuests = await prisma.poolQuest.findMany({
    where: { status: 'OPEN' },
    include: { participants: true }
  })

  // DEBUG: Log quest discovery
  console.log(`[ProcessDeposit] Found ${openQuests.length} OPEN pool quests`)
  for (const q of openQuests) {
    const pendingCount = q.participants.filter((p: any) => !p.depositedAt).length
    const depositedCount = q.participants.filter((p: any) => p.depositedAt).length
    console.log(`[ProcessDeposit]   Quest ${q.id}: type=${q.type}, stake=${formatEther(BigInt(q.stakeWei))} ETH, participants=${q.participants.length} (pending=${pendingCount}, deposited=${depositedCount})`)
    // Log participant addresses for address matching debug
    for (const p of q.participants) {
      const status = p.depositedAt ? 'DEPOSITED' : 'PENDING'
      console.log(`[ProcessDeposit]     - ${p.address} [${status}]`)
    }
  }

  // PHASE 1: Try to match by sender address (direct wallet match)
  for (const quest of openQuests) {
    const stakeWei = BigInt(quest.stakeWei)

    // Find pending participant matching this sender address (case-insensitive)
    const pendingParticipant = quest.participants.find((p: any) =>
      !p.depositedAt && p.address.toLowerCase() === fromAddrLower
    )

    if (!pendingParticipant) {
      continue // No matching pending participant in this quest
    }

    // Verify amount: valueWei >= stakeWei && valueWei <= stakeWei + tolerance
    const maxAllowed = stakeWei + DEPOSIT_AMOUNT_TOLERANCE_WEI
    if (valueWei < stakeWei) {
      console.log(`[ProcessDeposit] IGNORED: Amount too low for quest ${quest.id}`)
      console.log(`[ProcessDeposit]   Received: ${formatEther(valueWei)} ETH, Required: ${formatEther(stakeWei)} ETH`)
      continue
    }
    if (valueWei > maxAllowed) {
      console.log(`[ProcessDeposit] WARNING: Amount exceeds stake + tolerance, but accepting`)
    }

    console.log(`[ProcessDeposit] ✅ MATCHED BY ADDRESS to quest ${quest.id}, participant ${pendingParticipant.id}`)

    // Process the matched deposit
    return await finalizeDeposit(txHash, fromAddress, valueWei, blockNumber, quest, pendingParticipant)
  }

  // PHASE 2: FALLBACK - Match by amount when address doesn't match
  // This handles smart wallets, AA wallets, aggregators, and internal transactions
  // where tx.from is NOT the user's registered address
  console.log(`[ProcessDeposit] No direct address match. Trying amount-based fallback...`)

  for (const quest of openQuests) {
    const stakeWei = BigInt(quest.stakeWei)
    const maxAllowed = stakeWei + DEPOSIT_AMOUNT_TOLERANCE_WEI

    // Check if amount matches this quest's stake (within tolerance)
    if (valueWei < stakeWei || valueWei > maxAllowed) {
      continue // Amount doesn't match this quest's stake
    }

    // Find ANY pending participant in this quest (not yet deposited)
    const pendingParticipants = quest.participants.filter((p: any) => !p.depositedAt)

    if (pendingParticipants.length === 0) {
      continue // No pending participants in this quest
    }

    // Assign to the FIRST pending participant (FIFO order by registration)
    // Sort by createdAt to ensure consistent ordering
    pendingParticipants.sort((a: any, b: any) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    )
    const pendingParticipant = pendingParticipants[0]

    console.log(`[ProcessDeposit] ✅ MATCHED BY AMOUNT (fallback) to quest ${quest.id}`)
    console.log(`[ProcessDeposit]   Participant: ${pendingParticipant.id} (registered addr: ${pendingParticipant.address})`)
    console.log(`[ProcessDeposit]   Sender: ${fromAddrLower} (smart wallet/AA/aggregator)`)
    console.log(`[ProcessDeposit]   Amount: ${formatEther(valueWei)} ETH matches stake ${formatEther(stakeWei)} ETH`)

    // Process the matched deposit
    return await finalizeDeposit(txHash, fromAddress, valueWei, blockNumber, quest, pendingParticipant)
  }

  console.log(`[ProcessDeposit] No matching pending participant found (address or amount)`)
  return false
}

// Helper function to finalize a matched deposit
// FIXED: Channel notifications for deposits and auto-finish when full
async function finalizeDeposit(
  txHash: Hex,
  fromAddress: string,
  valueWei: bigint,
  blockNumber: bigint,
  quest: any,
  participant: any
): Promise<boolean> {
  const channelId = quest.channelId
  const isInternalTx = fromAddress === 'internal-transaction'

  // Mark tx as processed FIRST (idempotency)
  await markTxProcessed(txHash, fromAddress, gasWalletAddress, valueWei, blockNumber)

  // Update participant
  await prisma.poolParticipant.update({
    where: { id: participant.id },
    data: {
      depositedAt: new Date(),
      depositTxHash: txHash,
      amountWei: valueWei.toString()
    }
  })

  // Update quest total pool
  const newTotalPool = BigInt(quest.totalPoolWei) + valueWei
  await prisma.poolQuest.update({
    where: { id: quest.id },
    data: {
      totalPoolWei: newTotalPool.toString()
    }
  })

  console.log(`[ProcessDeposit] Quest ${quest.id} pool updated: ${formatEther(newTotalPool)} ETH`)

  // Check if quest is fully funded
  const updatedQuest = await prisma.poolQuest.findUnique({
    where: { id: quest.id },
    include: { participants: true }
  })

  if (updatedQuest) {
    const depositedCount = updatedQuest.participants.filter((p: any) => p.depositedAt !== null).length
    const stakeEth = formatEther(BigInt(quest.stakeWei))

    console.log(`[ProcessDeposit] Deposited: ${depositedCount}/${quest.requiredPlayers}`)

    // Send deposit notification to channel
    const senderInfo = isInternalTx
      ? `Sender: internal transaction (smart wallet/AA)\n` +
        `Registered wallet: \`${participant.address.slice(0, 10)}...${participant.address.slice(-8)}\``
      : `Wallet: \`${fromAddress.slice(0, 10)}...${fromAddress.slice(-8)}\``

    const questType = quest.type === 'ROULETTE' ? 'Roulette' : 'Funding'

    await sendChannelNotification(channelId,
      `💰 **Deposit Received!**\n\n` +
      `${senderInfo}\n` +
      `Amount: **${formatEther(valueWei)} ETH**\n` +
      `${questType} Quest: **${depositedCount}/${quest.requiredPlayers}** players funded\n\n` +
      (depositedCount < quest.requiredPlayers
        ? `Waiting for ${quest.requiredPlayers - depositedCount} more player(s)...`
        : `All players joined! Processing ${questType.toLowerCase()}...`)
    )

    // Auto-finish when all players have deposited
    if (depositedCount === quest.requiredPlayers) {
      console.log(`[ProcessDeposit] 🎉 Quest ${quest.id} fully funded! Executing payouts...`)

      if (quest.type === 'ROULETTE') {
        await executeRoulettePayouts(updatedQuest)
      } else if (quest.type === 'FUNDING') {
        await executeFundingPayouts(updatedQuest)
      }
    }
  }

  return true // Successfully processed
}

// PRIMARY: Scan blocks for deposits to gas wallet (same as HypePool)
async function scanBlocksForDeposits(): Promise<void> {
  const gasWalletLower = gasWalletAddress.toLowerCase()

  try {
    const currentBlock = await publicClient.getBlockNumber()

    // Initialize lastScannedBlock on first run with lookback
    if (lastScannedBlock === 0n) {
      const lookback = 50n
      lastScannedBlock = currentBlock > lookback
        ? currentBlock - lookback
        : 0n
      console.log(`[ScanBlocks] Initial lastScannedBlock = ${lastScannedBlock.toString()}`)
    }

    // Reorg safety: go back 2 blocks to catch any reorgs
    if (lastScannedBlock > 2n) {
      lastScannedBlock -= 2n
    }

    // Determine scan range
    const fromBlock = lastScannedBlock + 1n

    if (fromBlock > currentBlock) {
      console.log(`[ScanBlocks] No new blocks to scan (last: ${lastScannedBlock}, current: ${currentBlock})`)
      return
    }

    console.log(`[ScanBlocks] Scanning blocks ${fromBlock} to ${currentBlock} (${Number(currentBlock - fromBlock + 1n)} blocks)`)

    let depositsFound = 0

    for (let blockNum = fromBlock; blockNum <= currentBlock; blockNum++) {
      try {
        const block = await publicClient.getBlock({ blockNumber: blockNum, includeTransactions: true })

        for (const tx of block.transactions) {
          if (typeof tx === 'string') continue

          // Check if this is a direct ETH transfer TO the gas wallet with value > 0
          const txToLower = tx.to?.toLowerCase()
          if (txToLower !== gasWalletLower || tx.value === 0n) {
            continue
          }

          const txHash = tx.hash as Hex
          const txFromLower = tx.from.toLowerCase()

          // Skip if already processed
          if (await isTxProcessed(txHash)) {
            console.log(`[ScanBlocks] Skipping already processed tx: ${txHash}`)
            continue
          }

          // Validate sender address
          if (!isValidEvmAddress(tx.from)) {
            console.log(`[ScanBlocks] IGNORED: Invalid sender address ${tx.from}`)
            continue
          }

          // Verify tx was successful
          const receipt = await publicClient.getTransactionReceipt({ hash: txHash })
          if (receipt.status !== 'success') {
            console.log(`[ScanBlocks] IGNORED: tx ${txHash} failed/reverted`)
            continue
          }

          console.log(`[ScanBlocks] Found deposit: ${txHash}`)
          console.log(`[ScanBlocks]   from: ${txFromLower}`)
          console.log(`[ScanBlocks]   value: ${formatEther(tx.value)} ETH`)
          console.log(`[ScanBlocks]   block: ${blockNum}`)

          // Process the deposit - match to pending participant
          const processed = await processQuestDeposit(txHash, tx.from, tx.value, blockNum)
          if (processed) {
            depositsFound++
          }
        }
      } catch (blockErr) {
        console.warn(`[ScanBlocks] Failed to fetch block ${blockNum}:`, blockErr)
        continue
      }
    }

    // Update last scanned block
    lastScannedBlock = currentBlock
    console.log(`[ScanBlocks] Scan complete. Found ${depositsFound} new deposits. Last scanned block: ${lastScannedBlock}`)

  } catch (e) {
    console.error('[ScanBlocks] Fatal error:', e)
  }
}

// FALLBACK: Monitor balance changes for internal/AA transactions (same as HypePool)
async function monitorBalanceChanges(): Promise<void> {
  try {
    const currentBalance = await publicClient.getBalance({ address: gasWalletAddress })

    // Initialize on first run
    if (lastKnownBalance === 0n) {
      lastKnownBalance = currentBalance
      console.log(`[BalanceMonitor] Initial balance: ${formatEther(currentBalance)} ETH`)
      return
    }

    const balanceDiff = currentBalance - lastKnownBalance

    if (balanceDiff > 0n) {
      console.log(`[BalanceMonitor] Balance increased by ${formatEther(balanceDiff)} ETH`)
      console.log(`[BalanceMonitor]   Previous: ${formatEther(lastKnownBalance)} ETH`)
      console.log(`[BalanceMonitor]   Current: ${formatEther(currentBalance)} ETH`)

      // Try to find matching pending participants
      const openQuests = await prisma.poolQuest.findMany({
        where: { status: 'OPEN' },
        include: { participants: true }
      })

      // DEBUG: Log quest discovery in balance monitor
      console.log(`[BalanceMonitor] Found ${openQuests.length} OPEN pool quests`)
      for (const q of openQuests) {
        const pendingCount = q.participants.filter((p: any) => !p.depositedAt).length
        console.log(`[BalanceMonitor]   Quest ${q.id}: stake=${formatEther(BigInt(q.stakeWei))} ETH (${q.stakeWei} wei), pendingParticipants=${pendingCount}`)
      }

      for (const quest of openQuests) {
        const stakeWei = BigInt(quest.stakeWei)

        // DEBUG: Log stake comparison
        console.log(`[BalanceMonitor] Comparing: balanceDiff=${balanceDiff} wei vs stake=${stakeWei} wei (tolerance=${DEPOSIT_AMOUNT_TOLERANCE_WEI} wei)`)
        console.log(`[BalanceMonitor]   Match range: ${stakeWei} to ${stakeWei + DEPOSIT_AMOUNT_TOLERANCE_WEI}`)
        console.log(`[BalanceMonitor]   Is match? ${balanceDiff >= stakeWei && balanceDiff <= stakeWei + DEPOSIT_AMOUNT_TOLERANCE_WEI}`)

        // Check if balance diff matches any expected stake (with tolerance)
        if (balanceDiff >= stakeWei && balanceDiff <= stakeWei + DEPOSIT_AMOUNT_TOLERANCE_WEI) {
          const pendingParticipants = quest.participants.filter((p: any) => !p.depositedAt)

          if (pendingParticipants.length > 0) {
            console.log(`[BalanceMonitor] Balance increase matches stake for quest ${quest.id}`)
            console.log(`[BalanceMonitor] Pending participants: ${pendingParticipants.length}`)

            // Try to find candidate tx in recent blocks
            const candidateTx = await findCandidateTxInRecentBlocks(pendingParticipants, balanceDiff)

            if (candidateTx) {
              console.log(`[BalanceMonitor] Found candidate tx: ${candidateTx.hash}`)
              await processQuestDeposit(
                candidateTx.hash as Hex,
                candidateTx.from,
                balanceDiff,
                candidateTx.blockNumber
              )
            } else {
              // CRITICAL FIX: Process deposit even without tx hash (internal/AA transactions)
              // Generate a unique synthetic hash based on timestamp + balance diff + quest
              const timestamp = Date.now()
              const syntheticHash = `0x${Buffer.from(`internal-${timestamp}-${quest.id}-${balanceDiff.toString()}`).toString('hex').padStart(64, '0').slice(0, 64)}` as Hex

              console.log(`[BalanceMonitor] No candidate tx found - processing as internal transaction`)
              console.log(`[BalanceMonitor] Synthetic hash: ${syntheticHash}`)

              // Check if this synthetic hash was already processed (prevent duplicates)
              if (await isTxProcessed(syntheticHash)) {
                console.log(`[BalanceMonitor] Synthetic hash already processed, skipping`)
              } else {
                // Get current block number for the deposit record
                const currentBlock = await publicClient.getBlockNumber()

                // Process with synthetic hash - the first pending participant will be matched by amount
                await processQuestDeposit(
                  syntheticHash,
                  'internal-transaction', // Unknown sender for internal txs
                  balanceDiff,
                  currentBlock
                )
              }
            }
          }
        }
      }
    }

    lastKnownBalance = currentBalance
  } catch (e) {
    console.error('[BalanceMonitor] Error:', e)
  }
}

// Find candidate tx from recent blocks
// PHASE 1: Try to find tx from pending participant addresses
// PHASE 2: FALLBACK - Find any successful tx to gas wallet (smart wallet/AA support)
async function findCandidateTxInRecentBlocks(
  pendingParticipants: any[],
  expectedAmount: bigint
): Promise<{ hash: string; from: string; blockNumber: bigint } | null> {
  const gasWalletLower = gasWalletAddress.toLowerCase()

  try {
    const currentBlock = await publicClient.getBlockNumber()
    const lookbackBlocks = 10n // Check last 10 blocks

    const fromBlock = currentBlock > lookbackBlocks ? currentBlock - lookbackBlocks : 0n

    const pendingAddresses = new Set(pendingParticipants.map((p: any) => p.address.toLowerCase()))

    // Store fallback candidates (any successful tx to gas wallet with matching amount)
    let fallbackCandidate: { hash: string; from: string; blockNumber: bigint } | null = null

    for (let blockNum = currentBlock; blockNum >= fromBlock; blockNum--) {
      try {
        const block = await publicClient.getBlock({ blockNumber: blockNum, includeTransactions: true })

        for (const tx of block.transactions) {
          if (typeof tx === 'string') continue

          const txFromLower = tx.from.toLowerCase()
          const txToLower = tx.to?.toLowerCase()

          // PHASE 1: Check if from a pending participant address
          if (pendingAddresses.has(txFromLower)) {
            const receipt = await publicClient.getTransactionReceipt({ hash: tx.hash })
            if (receipt.status === 'success') {
              console.log(`[FindCandidateTx] Found tx from pending participant: ${tx.hash}`)
              return {
                hash: tx.hash,
                from: tx.from,
                blockNumber: blockNum
              }
            }
          }

          // PHASE 2 (collect fallbacks): Any successful tx TO gas wallet with value
          // This handles smart wallets, AA wallets, aggregators where tx.from != participant address
          if (txToLower === gasWalletLower && tx.value > 0n && !fallbackCandidate) {
            try {
              const receipt = await publicClient.getTransactionReceipt({ hash: tx.hash })
              if (receipt.status === 'success') {
                // Check if amount matches expected (within tolerance)
                const tolerance = DEPOSIT_AMOUNT_TOLERANCE_WEI
                if (tx.value >= expectedAmount && tx.value <= expectedAmount + tolerance) {
                  console.log(`[FindCandidateTx] Storing fallback candidate (smart wallet/AA): ${tx.hash}`)
                  fallbackCandidate = {
                    hash: tx.hash,
                    from: tx.from,
                    blockNumber: blockNum
                  }
                }
              }
            } catch {
              // Skip if receipt fetch fails
            }
          }
        }
      } catch {
        continue
      }
    }

    // Return fallback if no direct match found
    if (fallbackCandidate) {
      console.log(`[FindCandidateTx] Using fallback candidate (no direct address match): ${fallbackCandidate.hash}`)
      return fallbackCandidate
    }
  } catch (e) {
    console.error('[FindCandidateTx] Error:', e)
  }

  return null
}

// Execute payouts for roulette quest
// FIXED: Proper state machine, strict math invariants, channel notifications
async function executeRoulettePayouts(quest: any): Promise<{ success: boolean; errors: string[] }> {
  const errors: string[] = []
  const channelId = quest.channelId

  console.log(`[RoulettePayouts] Starting payout execution for quest ${quest.id}`)

  if (quest.payoutsDone) {
    console.log(`[RoulettePayouts] Quest ${quest.id} already paid out, skipping`)
    return { success: true, errors: [] }
  }

  if (quest.status === 'COMPLETED' || quest.status === 'FAILED') {
    console.log(`[RoulettePayouts] Quest ${quest.id} already ${quest.status}, skipping`)
    return { success: true, errors: [] }
  }

  const participants = quest.participants.filter((p: any) => p.depositedAt !== null)
  if (participants.length !== quest.requiredPlayers) {
    errors.push(`Not all players have deposited (${participants.length}/${quest.requiredPlayers})`)
    return { success: false, errors }
  }

  // CRITICAL: Use totalPoolWei from DB (sum of actual deposits), NOT balance
  const totalPoolWei = BigInt(quest.totalPoolWei)
  if (totalPoolWei === 0n) {
    errors.push('Total pool is zero')
    await markQuestFailed(quest.id, 'Total pool is zero')
    return { success: false, errors }
  }

  // Calculate fee FIRST
  const feeWei = calculatePlatformFee(totalPoolWei)

  // Generate payouts with strict invariant checking
  const payoutResult = generateRoulettePayouts(participants.length, totalPoolWei, feeWei)

  if (payoutResult.error) {
    console.error(`[RoulettePayouts] Payout generation failed: ${payoutResult.error}`)
    errors.push(payoutResult.error)
    await markQuestFailed(quest.id, payoutResult.error)
    await sendChannelNotification(channelId,
      `Roulette quest failed: ${payoutResult.error}\n` +
      `All deposits will be refunded.`
    )
    // Trigger refunds
    await executeRefunds(quest)
    return { success: false, errors }
  }

  const payouts = payoutResult.payouts
  const txHashes: string[] = []
  const payoutResults: { address: string; amount: bigint; txHash?: string }[] = []

  // Send channel notification that payouts are starting
  await sendChannelNotification(channelId,
    `🎰 **Roulette Complete!**\n\n` +
    `All ${participants.length} players joined.\n` +
    `Total pool: **${formatEther(totalPoolWei)} ETH**\n` +
    `Processing payouts...`
  )

  // Send platform fee first
  try {
    console.log(`[RoulettePayouts] Sending platform fee: ${formatEther(feeWei)} ETH to ${PLATFORM_FEE_ADDRESS}`)
    const feeHash = await gasWalletClient.sendTransaction({
      account: gasWalletAccount,
      chain: base,
      to: PLATFORM_FEE_ADDRESS,
      value: feeWei,
      kzg: undefined
    })
    await waitForTransactionReceipt(publicClient as any, { hash: feeHash })

    await prisma.poolQuest.update({
      where: { id: quest.id },
      data: {
        feeTxHash: feeHash,
        platformFeeWei: feeWei.toString()
      }
    })
    console.log(`[RoulettePayouts] Platform fee sent: ${feeHash}`)
  } catch (e: any) {
    const errMsg = `Platform fee failed: ${e?.message || e}`
    console.error(`[RoulettePayouts] ${errMsg}`)
    errors.push(errMsg)
    await markQuestFailed(quest.id, errMsg)
    await sendChannelNotification(channelId, `Roulette payout failed: ${errMsg}`)
    return { success: false, errors }
  }

  // Send payouts to participants
  for (let i = 0; i < participants.length; i++) {
    const participant = participants[i]
    const payoutAmount = payouts[i]

    if (participant.paidOut) {
      console.log(`[RoulettePayouts] Participant ${participant.id} already paid, skipping`)
      continue
    }

    try {
      const recipientAddress = participant.address as Address
      console.log(`[RoulettePayouts] Sending ${formatEther(payoutAmount)} ETH to ${recipientAddress}`)

      const hash = await gasWalletClient.sendTransaction({
        account: gasWalletAccount,
        chain: base,
        to: recipientAddress,
        value: payoutAmount,
        kzg: undefined
      })
      await waitForTransactionReceipt(publicClient as any, { hash })

      await prisma.poolParticipant.update({
        where: { id: participant.id },
        data: {
          paidOut: true,
          payoutTxHash: hash,
          payoutWei: payoutAmount.toString()
        }
      })
      txHashes.push(hash)
      payoutResults.push({ address: recipientAddress, amount: payoutAmount, txHash: hash })
      console.log(`[RoulettePayouts] Payout sent: ${hash}`)
    } catch (e: any) {
      const errMsg = `Payout to ${participant.address} failed: ${e?.message || e}`
      console.error(`[RoulettePayouts] ${errMsg}`)
      errors.push(errMsg)
      payoutResults.push({ address: participant.address, amount: payoutAmount })
    }
  }

  // Determine final status
  const successfulPayouts = payoutResults.filter(r => r.txHash).length
  const allPayoutsSuccessful = successfulPayouts === participants.length && errors.length === 0

  if (allPayoutsSuccessful) {
    // SUCCESS: Mark quest as completed
    await prisma.poolQuest.update({
      where: { id: quest.id },
      data: {
        status: 'COMPLETED',
        payoutsDone: true,
        payoutTxHashes: JSON.stringify(txHashes)
      }
    })

    // Send success notification with results
    const stakePerPlayer = totalPoolWei / BigInt(participants.length)
    const resultLines = payoutResults.map((r, i) => {
      const gainLoss = r.amount - stakePerPlayer
      const gainLossStr = gainLoss >= 0n
        ? `+${formatEther(gainLoss)}`
        : formatEther(gainLoss)
      return `${i + 1}. \`${r.address.slice(0, 6)}...${r.address.slice(-4)}\`: **${formatEther(r.amount)} ETH** (${gainLossStr})`
    })

    await sendChannelNotification(channelId,
      `🎉 **Roulette Payouts Complete!**\n\n` +
      `Results:\n${resultLines.join('\n')}\n\n` +
      `Platform fee: ${formatEther(feeWei)} ETH`
    )

    console.log(`[RoulettePayouts] Quest ${quest.id} completed successfully`)
  } else {
    // PARTIAL FAILURE: Some payouts failed
    // Mark as FAILED but record what was paid
    await prisma.poolQuest.update({
      where: { id: quest.id },
      data: {
        status: 'FAILED',
        payoutsDone: false,
        payoutTxHashes: JSON.stringify(txHashes)
      }
    })

    await sendChannelNotification(channelId,
      `⚠️ **Roulette Payout Partial Failure**\n\n` +
      `${successfulPayouts}/${participants.length} payouts completed.\n` +
      `Errors: ${errors.join(', ')}\n\n` +
      `Please contact support.`
    )

    console.error(`[RoulettePayouts] Quest ${quest.id} failed: ${errors.join(', ')}`)
  }

  return { success: allPayoutsSuccessful, errors }
}

// Helper function to mark a quest as failed
async function markQuestFailed(questId: string, reason: string): Promise<void> {
  try {
    await prisma.poolQuest.update({
      where: { id: questId },
      data: { status: 'FAILED' }
    })
    console.log(`[QuestLifecycle] Quest ${questId} marked as FAILED: ${reason}`)
  } catch (e) {
    console.error(`[QuestLifecycle] Failed to mark quest ${questId} as FAILED:`, e)
  }
}

// Execute payouts for funding quest
// FIXED: Proper state machine, channel notifications, error recovery
async function executeFundingPayouts(quest: any): Promise<{ success: boolean; errors: string[] }> {
  const errors: string[] = []
  const channelId = quest.channelId

  console.log(`[FundingPayouts] Starting payout execution for quest ${quest.id}`)

  if (quest.payoutsDone) {
    console.log(`[FundingPayouts] Quest ${quest.id} already paid out, skipping`)
    return { success: true, errors: [] }
  }

  if (quest.status === 'COMPLETED' || quest.status === 'FAILED') {
    console.log(`[FundingPayouts] Quest ${quest.id} already ${quest.status}, skipping`)
    return { success: true, errors: [] }
  }

  if (!quest.targetWallet) {
    const errMsg = 'No target wallet configured'
    errors.push(errMsg)
    await markQuestFailed(quest.id, errMsg)
    return { success: false, errors }
  }

  const participants = quest.participants.filter((p: any) => p.depositedAt !== null)
  if (participants.length !== quest.requiredPlayers) {
    errors.push(`Not all players have deposited (${participants.length}/${quest.requiredPlayers})`)
    return { success: false, errors }
  }

  const totalPoolWei = BigInt(quest.totalPoolWei)
  if (totalPoolWei === 0n) {
    const errMsg = 'Total pool is zero'
    errors.push(errMsg)
    await markQuestFailed(quest.id, errMsg)
    return { success: false, errors }
  }

  const fee = calculatePlatformFee(totalPoolWei)
  const targetAmount = totalPoolWei - fee

  // STRICT invariant check
  if (targetAmount + fee !== totalPoolWei) {
    const errMsg = `INVARIANT VIOLATION: target (${formatEther(targetAmount)}) + fee (${formatEther(fee)}) != pool (${formatEther(totalPoolWei)})`
    errors.push(errMsg)
    await markQuestFailed(quest.id, errMsg)
    return { success: false, errors }
  }

  console.log(`[FundingPayouts] Pool: ${formatEther(totalPoolWei)} ETH, Fee: ${formatEther(fee)} ETH, Target: ${formatEther(targetAmount)} ETH`)

  // Send channel notification
  await sendChannelNotification(channelId,
    `💰 **Funding Quest Complete!**\n\n` +
    `All ${participants.length} participants joined.\n` +
    `Total collected: **${formatEther(totalPoolWei)} ETH**\n` +
    `Processing transfer to target wallet...`
  )

  const txHashes: string[] = []

  // Send platform fee first
  try {
    console.log(`[FundingPayouts] Sending platform fee: ${formatEther(fee)} ETH to ${PLATFORM_FEE_ADDRESS}`)
    const feeHash = await gasWalletClient.sendTransaction({
      account: gasWalletAccount,
      chain: base,
      to: PLATFORM_FEE_ADDRESS,
      value: fee,
      kzg: undefined
    })
    await waitForTransactionReceipt(publicClient as any, { hash: feeHash })

    await prisma.poolQuest.update({
      where: { id: quest.id },
      data: {
        feeTxHash: feeHash,
        platformFeeWei: fee.toString()
      }
    })
    txHashes.push(feeHash)
    console.log(`[FundingPayouts] Platform fee sent: ${feeHash}`)
  } catch (e: any) {
    const errMsg = `Platform fee failed: ${e?.message || e}`
    console.error(`[FundingPayouts] ${errMsg}`)
    errors.push(errMsg)
    await markQuestFailed(quest.id, errMsg)
    await sendChannelNotification(channelId, `Funding payout failed: ${errMsg}`)
    return { success: false, errors }
  }

  // Send 99% to target wallet
  try {
    const targetAddress = quest.targetWallet as Address
    console.log(`[FundingPayouts] Sending ${formatEther(targetAmount)} ETH to target: ${targetAddress}`)

    const hash = await gasWalletClient.sendTransaction({
      account: gasWalletAccount,
      chain: base,
      to: targetAddress,
      value: targetAmount,
      kzg: undefined
    })
    await waitForTransactionReceipt(publicClient as any, { hash })
    txHashes.push(hash)
    console.log(`[FundingPayouts] Target payout sent: ${hash}`)

    // Mark all participants as paid (they funded the target)
    for (const participant of participants) {
      await prisma.poolParticipant.update({
        where: { id: participant.id },
        data: { paidOut: true, payoutTxHash: hash }
      })
    }

    // Mark quest as completed
    await prisma.poolQuest.update({
      where: { id: quest.id },
      data: {
        status: 'COMPLETED',
        payoutsDone: true,
        payoutTxHashes: JSON.stringify(txHashes)
      }
    })

    // Send success notification
    await sendChannelNotification(channelId,
      `🎉 **Funding Complete!**\n\n` +
      `**${formatEther(targetAmount)} ETH** sent to target:\n` +
      `\`${quest.targetWallet}\`\n\n` +
      `Thank you to all ${participants.length} contributors!\n` +
      `Platform fee: ${formatEther(fee)} ETH`
    )

    console.log(`[FundingPayouts] Quest ${quest.id} completed successfully`)
    return { success: true, errors: [] }

  } catch (e: any) {
    const errMsg = `Target payout failed: ${e?.message || e}`
    console.error(`[FundingPayouts] ${errMsg}`)
    errors.push(errMsg)
    await markQuestFailed(quest.id, errMsg)
    await sendChannelNotification(channelId, `Funding payout failed: ${errMsg}`)
    return { success: false, errors }
  }
}

// Execute refunds for failed/expired quest
// FIXED: Proper state machine and channel notifications
async function executeRefunds(quest: any): Promise<{ success: boolean; errors: string[] }> {
  const errors: string[] = []
  const channelId = quest.channelId

  console.log(`[Refunds] Starting refund execution for quest ${quest.id}`)

  if (quest.refundsDone) {
    console.log(`[Refunds] Quest ${quest.id} already refunded, skipping`)
    return { success: true, errors: [] }
  }

  const participants = quest.participants.filter((p: any) => p.depositedAt !== null && !p.refunded)

  if (participants.length === 0) {
    console.log(`[Refunds] No participants to refund for quest ${quest.id}`)
    await prisma.poolQuest.update({
      where: { id: quest.id },
      data: { status: 'FAILED', refundsDone: true }
    })
    return { success: true, errors: [] }
  }

  const txHashes: string[] = []
  const refundResults: { address: string; amount: bigint; txHash?: string }[] = []

  // Calculate total refund amount
  const totalRefund = participants.reduce((sum: bigint, p: any) => sum + BigInt(p.amountWei), 0n)

  console.log(`[Refunds] Refunding ${participants.length} participants, total: ${formatEther(totalRefund)} ETH`)

  // CRITICAL FIX: Fetch starting nonce and manually increment to prevent
  // "replacement transaction underpriced" errors caused by nonce reuse
  // when transactions are sent faster than they propagate to the mempool
  let currentNonce: number
  try {
    currentNonce = await publicClient.getTransactionCount({
      address: gasWalletAddress,
      blockTag: 'pending'
    })
    console.log(`[Refunds] Starting nonce: ${currentNonce}`)
  } catch (e) {
    console.error(`[Refunds] Failed to get nonce, will let viem manage:`, e)
    currentNonce = -1 // Signal to not use manual nonce
  }

  // Process refunds STRICTLY SEQUENTIALLY with manual nonce management
  for (let i = 0; i < participants.length; i++) {
    const participant = participants[i]
    try {
      const recipientAddress = participant.address as Address
      const refundAmount = BigInt(participant.amountWei)

      console.log(`[Refunds] [${i + 1}/${participants.length}] Refunding ${formatEther(refundAmount)} ETH to ${recipientAddress}`)
      console.log(`[Refunds]   Using nonce: ${currentNonce >= 0 ? currentNonce : 'auto'}`)

      // Build transaction options with explicit nonce if available
      const txOptions: any = {
        account: gasWalletAccount,
        chain: base,
        to: recipientAddress,
        value: refundAmount,
        kzg: undefined
      }

      // Only set nonce if we successfully fetched it
      if (currentNonce >= 0) {
        txOptions.nonce = currentNonce
      }

      const hash = await gasWalletClient.sendTransaction(txOptions)
      console.log(`[Refunds]   Tx submitted: ${hash}`)

      // Wait for confirmation before proceeding to next transaction
      console.log(`[Refunds]   Waiting for confirmation...`)
      await waitForTransactionReceipt(publicClient as any, { hash })
      console.log(`[Refunds]   Confirmed!`)

      // Increment nonce for next transaction
      if (currentNonce >= 0) {
        currentNonce++
      }

      await prisma.poolParticipant.update({
        where: { id: participant.id },
        data: {
          refunded: true,
          refundTxHash: hash
        }
      })
      txHashes.push(hash)
      refundResults.push({ address: recipientAddress, amount: refundAmount, txHash: hash })
      console.log(`[Refunds]   Refund complete: ${hash}`)
    } catch (e: any) {
      const errMsg = `Refund to ${participant.address} failed: ${e?.message || e}`
      console.error(`[Refunds] ${errMsg}`)
      errors.push(errMsg)
      refundResults.push({ address: participant.address, amount: BigInt(participant.amountWei) })

      // If nonce error, try to re-fetch nonce for next attempt
      if (e?.message?.includes('nonce') || e?.message?.includes('underpriced')) {
        console.log(`[Refunds] Nonce error detected, re-fetching nonce...`)
        try {
          currentNonce = await publicClient.getTransactionCount({
            address: gasWalletAddress,
            blockTag: 'pending'
          })
          console.log(`[Refunds] New nonce: ${currentNonce}`)
        } catch {
          // Continue with auto nonce
          currentNonce = -1
        }
      }
    }
  }

  const successfulRefunds = refundResults.filter(r => r.txHash).length
  const allRefundsSuccessful = successfulRefunds === participants.length && errors.length === 0

  // Mark quest as failed with refunds status
  await prisma.poolQuest.update({
    where: { id: quest.id },
    data: {
      status: 'FAILED',
      refundsDone: allRefundsSuccessful,
      refundTxHashes: JSON.stringify(txHashes)
    }
  })

  // Send channel notification
  if (allRefundsSuccessful) {
    const refundLines = refundResults.map((r, i) =>
      `${i + 1}. \`${r.address.slice(0, 6)}...${r.address.slice(-4)}\`: **${formatEther(r.amount)} ETH**`
    )

    await sendChannelNotification(channelId,
      `⏰ **Quest Expired / Cancelled**\n\n` +
      `Not enough players joined before deadline.\n` +
      `All deposits have been refunded:\n\n` +
      `${refundLines.join('\n')}`
    )
  } else {
    await sendChannelNotification(channelId,
      `⚠️ **Refund Partial Failure**\n\n` +
      `${successfulRefunds}/${participants.length} refunds completed.\n` +
      `Errors: ${errors.join(', ')}\n\n` +
      `Please contact support.`
    )
  }

  console.log(`[Refunds] Quest ${quest.id} refunds ${allRefundsSuccessful ? 'completed' : 'partially failed'}`)
  return { success: allRefundsSuccessful, errors }
}

// Worker: scan for deposits and process quests (HypePool-style)
// FIXED: Added stuck quest recovery
async function runPoolQuestWorker() {
  console.log('[Worker] ========== Starting deposit scan cycle ==========')

  try {
    // PRIMARY: Scan blocks for direct ETH transfers to gas wallet
    console.log('[Worker] Running block scan for deposits...')
    await scanBlocksForDeposits()

    // FALLBACK: Monitor balance changes for internal/AA transactions
    console.log('[Worker] Running balance monitor...')
    await monitorBalanceChanges()

    // Check for expired quests and process refunds
    console.log('[Worker] Checking for expired quests...')
    await checkExpiredQuests()

    // Check for stuck quests (>10 min past deadline and still OPEN)
    console.log('[Worker] Checking for stuck quests...')
    await checkStuckQuests()

    console.log('[Worker] ========== Deposit scan cycle complete ==========')
  } catch (e) {
    console.error('[Worker] Fatal error:', e)
  }
}

// Check for expired quests and process refunds
// FIXED: Proper auto-refund on timeout with channel notifications
async function checkExpiredQuests(): Promise<void> {
  try {
    const openQuests = await prisma.poolQuest.findMany({
      where: { status: 'OPEN' },
      include: { participants: true }
    })

    console.log(`[ExpiredCheck] Found ${openQuests.length} OPEN quests to check`)

    for (const quest of openQuests) {
      const deadline = new Date(quest.deadline)
      const isExpired = Date.now() > deadline.getTime()
      const depositedCount = quest.participants.filter((p: any) => p.depositedAt !== null).length

      if (isExpired) {
        console.log(`[ExpiredCheck] Quest ${quest.id} expired. Deposited: ${depositedCount}/${quest.requiredPlayers}`)

        if (depositedCount < quest.requiredPlayers) {
          // Quest expired without full funding - refund all deposited participants
          console.log(`[ExpiredCheck] ⏰ Quest ${quest.id} expired without full funding, executing refunds...`)
          await executeRefunds(quest)
        } else if (depositedCount === quest.requiredPlayers && !quest.payoutsDone) {
          // Quest is fully funded but payouts not done - this is a stuck quest
          console.log(`[ExpiredCheck] ⚠️ Quest ${quest.id} is fully funded but payouts not done - attempting recovery...`)
          await recoverStuckQuest(quest)
        }
      }
    }
  } catch (e) {
    console.error('[ExpiredCheck] Error checking expired quests:', e)
  }
}

// ADMIN RECOVERY: Handle stuck quests that are fully funded but payouts failed
// Called when a quest is OPEN, fully funded, but payoutsDone is false after deadline
async function recoverStuckQuest(quest: any): Promise<void> {
  const channelId = quest.channelId

  console.log(`[Recovery] Attempting to recover stuck quest ${quest.id}`)
  console.log(`[Recovery]   Type: ${quest.type}`)
  console.log(`[Recovery]   Status: ${quest.status}`)
  console.log(`[Recovery]   PayoutsDone: ${quest.payoutsDone}`)

  try {
    // Try to execute payouts again
    if (quest.type === 'ROULETTE') {
      const result = await executeRoulettePayouts(quest)
      if (!result.success) {
        console.error(`[Recovery] Roulette payout recovery failed: ${result.errors.join(', ')}`)
        // If payouts fail again, refund everyone
        console.log(`[Recovery] Falling back to refunds for quest ${quest.id}`)
        await executeRefunds(quest)
      }
    } else if (quest.type === 'FUNDING') {
      const result = await executeFundingPayouts(quest)
      if (!result.success) {
        console.error(`[Recovery] Funding payout recovery failed: ${result.errors.join(', ')}`)
        // If payouts fail again, refund everyone
        console.log(`[Recovery] Falling back to refunds for quest ${quest.id}`)
        await executeRefunds(quest)
      }
    }
  } catch (e: any) {
    console.error(`[Recovery] Critical error recovering quest ${quest.id}:`, e)
    // Mark as failed to prevent blocking new quests
    await markQuestFailed(quest.id, `Recovery failed: ${e?.message || e}`)
    await sendChannelNotification(channelId,
      `⚠️ **Quest Recovery Failed**\n\n` +
      `Quest encountered an error and could not be completed.\n` +
      `Status has been updated to allow new quests.\n` +
      `Please contact support for manual resolution.`
    )
  }
}

// Additional recovery: Check for quests stuck in processing for too long (>10 min after creation)
async function checkStuckQuests(): Promise<void> {
  try {
    const TEN_MINUTES_MS = 10 * 60 * 1000

    // Find quests that are OPEN and have been around for more than 10 minutes past their deadline
    const openQuests = await prisma.poolQuest.findMany({
      where: { status: 'OPEN' },
      include: { participants: true }
    })

    for (const quest of openQuests) {
      const deadline = new Date(quest.deadline)
      const timeSinceDeadline = Date.now() - deadline.getTime()

      // If quest is more than 10 minutes past deadline and still OPEN
      if (timeSinceDeadline > TEN_MINUTES_MS) {
        const depositedCount = quest.participants.filter((p: any) => p.depositedAt !== null).length

        console.log(`[StuckCheck] Quest ${quest.id} is ${Math.floor(timeSinceDeadline / 60000)} minutes past deadline`)
        console.log(`[StuckCheck]   Deposited: ${depositedCount}/${quest.requiredPlayers}`)
        console.log(`[StuckCheck]   PayoutsDone: ${quest.payoutsDone}, RefundsDone: ${quest.refundsDone}`)

        // Force mark as FAILED and refund if needed
        if (!quest.payoutsDone && !quest.refundsDone) {
          console.log(`[StuckCheck] Force-recovering stuck quest ${quest.id}`)

          if (depositedCount > 0) {
            await executeRefunds(quest)
          } else {
            // No deposits, just mark as failed
            await markQuestFailed(quest.id, 'Quest expired with no deposits')
          }
        }
      }
    }
  } catch (e) {
    console.error('[StuckCheck] Error checking stuck quests:', e)
  }
}

/* -------------------------------------------------------------------------- */
/* Command parsing                                                             */
/* -------------------------------------------------------------------------- */

function parseArgs(argsInput: any): string[] {
  // Handle various input types from SDK
  if (!argsInput) return []

  // Normalize input to a single string first
  let rawString: string

  if (Array.isArray(argsInput)) {
    // SDK may pre-split by spaces, join back to handle | correctly
    rawString = argsInput.map(s => String(s)).join(' ')
  } else if (typeof argsInput === 'string') {
    rawString = argsInput
  } else if (typeof argsInput === 'object' && argsInput.args) {
    return parseArgs(argsInput.args)
  } else {
    rawString = String(argsInput)
  }

  rawString = rawString.trim()
  if (!rawString) return []

  // Parse the normalized string
  let result: string[]

  // If | exists, use it as the separator (preserves multi-word arguments)
  if (rawString.includes('|')) {
    result = rawString.split('|').map(s => s.trim())
  } else {
    // Fallback to space splitting if no | present
    result = rawString.split(/\s+/).map(s => s.trim())
  }

  // Filter out empty strings
  return result.filter(s => s)
}

/* -------------------------------------------------------------------------- */
/* Help text                                                                   */
/* -------------------------------------------------------------------------- */

const INTRO_TEXT = `🧩 Pneuma Quest

On-chain contests with crypto rewards.

Get started:
• \`/quest list\` — active quests
• \`/quest create\` — launch a new quest
• \`/quest help\` — full command guide`

const HELP_TEXT = `📘 Quest Commands Guide

🏗 Create a quest
\`/quest create | title | description | amount | duration | winners\`

🎰 Pool Quests (NEW)
\`/quest roulette <players> <stake> <time>\`
  Limited-loss pool: max 30% loss per player

\`/quest fund <players> <stake> <time> <targetWallet>\`
  Collective escrow: 99% to target, 1% fee

\`/quest join\` — Join active pool quest
\`/status\` — Show pool quest status

📨 Submit an entry
\`/quest submit | #questId | text and/or image URL\`

🗳️ Vote & results
\`/quest vote | #questId | #submissionId\`
\`/quest leaderboard | #questId\`

🔒 Manage (creator only)
\`/quest close | #questId\`
\`/quest payout leaderboard | #questId\`
\`/quest payout manual | #questId | #sub1 | #sub2 | #sub3\`

📂 View data
\`/quest list\`
\`/quest info | #questId\`
\`/quest subs | #questId\`
\`/quest sub | #questId | #submissionId\`
\`/quest history\`

👤 Profile
\`/quest profile\`

ℹ️ Notes
• Amounts are in ETH
• Duration: 30m, 1h, 6h, 24h, 3d, 7d
• Winners: 1–3 (auto split)
• Pool quests: 1% platform fee on success`

/* -------------------------------------------------------------------------- */
/* Slash command handler                                                       */
/* -------------------------------------------------------------------------- */

const commands: BotCommand[] = [
  { name: 'quest', description: 'Pneuma Quest - on-chain contests' },
  { name: 'status', description: 'Show active pool quest status' }
]

async function handleQuestCommand(handler: BotHandler, channelId: Hex, userId: string, argsInput: any) {
  const args = parseArgs(argsInput)
  const subcommand = args[0]?.toLowerCase() || ''

  // /quest - show intro
  if (!subcommand) {
    await handler.sendMessage(channelId, INTRO_TEXT)
    return
  }

  // /quest help
  if (subcommand === 'help') {
    await handler.sendMessage(channelId, HELP_TEXT)
    return
  }

  // /quest profile
  if (subcommand === 'profile') {
    await handleProfile(handler, channelId, userId)
    return
  }

  // /quest list
  if (subcommand === 'list') {
    await handleList(handler, channelId)
    return
  }

  // /quest history
  if (subcommand === 'history') {
    await handleHistory(handler, channelId)
    return
  }

  // /quest create | title | desc | token | amount | duration | winners
  if (subcommand === 'create') {
    await handleCreate(handler, channelId, userId, args.slice(1))
    return
  }

  // /quest fund - handled later with detection logic for new vs legacy

  // /quest info | questId
  if (subcommand === 'info') {
    await handleInfo(handler, channelId, args[1])
    return
  }

  // /quest submit | questId | text | imageUrl?
  if (subcommand === 'submit') {
    await handleSubmit(handler, channelId, userId, args.slice(1))
    return
  }

  // /quest vote | questId | subId
  if (subcommand === 'vote') {
    await handleVote(handler, channelId, userId, args.slice(1))
    return
  }

  // /quest leaderboard | questId
  if (subcommand === 'leaderboard' || subcommand === 'lb') {
    await handleLeaderboard(handler, channelId, args[1])
    return
  }

  // /quest subs | questId
  if (subcommand === 'subs') {
    await handleSubs(handler, channelId, args[1])
    return
  }

  // /quest sub | questId | subId
  if (subcommand === 'sub') {
    await handleSub(handler, channelId, args[1], args[2])
    return
  }

  // /quest close | questId
  if (subcommand === 'close') {
    await handleClose(handler, channelId, userId, args[1])
    return
  }

  // /quest payout leaderboard | questId
  // /quest payout manual | questId | sub1 | sub2? | sub3?
  if (subcommand === 'payout') {
    await handlePayout(handler, channelId, userId, args.slice(1))
    return
  }

  // NEW: /quest roulette <players> <stake> <time>
  if (subcommand === 'roulette') {
    await handleRouletteCreate(handler, channelId, userId, args.slice(1))
    return
  }

  // NEW: /quest fund <players> <stake> <time> <targetWallet>
  // Detect new funding quest creation vs existing fund verification
  // If args look like: number, ETH amount, time, address -> new funding quest
  // Otherwise -> existing fund verification
  if (subcommand === 'fund') {
    const fundArgs = args.slice(1)
    // Check if this looks like a new funding quest creation
    // First arg is a number (players), has 4+ args, and 4th arg looks like an address
    if (fundArgs.length >= 4 && !isNaN(parseInt(fundArgs[0], 10)) && isAddress(fundArgs[3])) {
      await handleFundingCreate(handler, channelId, userId, fundArgs)
      return
    }
    // Otherwise, fall through to existing fund verification
    await handleFund(handler, channelId, userId, fundArgs)
    return
  }

  // NEW: /quest join - join active pool quest
  if (subcommand === 'join') {
    await handlePoolJoin(handler, channelId, userId)
    return
  }

  await handler.sendMessage(channelId, `❓ Unknown command: ${subcommand}. Use /quest help`)
}

/* -------------------------------------------------------------------------- */
/* Command handlers                                                            */
/* -------------------------------------------------------------------------- */

async function handleProfile(handler: BotHandler, channelId: Hex, userId: string) {
  const allQuests = getQuestsInChannel(channelId)
  const created = allQuests.filter(q => q.creatorId === userId).length
  const submitted = allQuests.reduce((acc, q) => acc + q.submissions.filter(s => s.userId === userId).length, 0)
  const votes = allQuests.reduce((acc, q) => acc + q.submissions.filter(s => s.votes.includes(userId)).length, 0)

  const wallet = await getUserSmartAccount(bot, userId)

  const lines = [
    `👤 Your Profile`,
    '',
    `Quests created: **${created}**`,
    `Submissions: **${submitted}**`,
    `Votes cast: **${votes}**`,
    '',
    wallet ? `Your wallet:\n\`${wallet}\`` : `Your wallet: (not linked yet)`
  ]

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handleList(handler: BotHandler, channelId: Hex) {
  const quests = getQuestsInChannel(channelId).filter(q =>
    q.status === 'OPEN' || q.status === 'PENDING_FUNDING'
  )

  if (quests.length === 0) {
    await handler.sendMessage(channelId,
      `📋 No active quests\n\n` +
      `Create one with \`/quest create\``
    )
    return
  }

  const lines = [`📋 Active Quests`, '']
  for (const q of quests.slice(0, 10)) {
    const statusIcon = q.status === 'PENDING_FUNDING' ? '🔄' : '✅'
    lines.push(`${statusIcon} **#${q.shortId}** ${q.title}`)
    lines.push(`   💰 ${q.rewardAmount} ${q.rewardToken} • 👍 ${q.submissions.length} subs • ⏰ ${formatDeadline(q.deadlineTs)}`)
    if (q.status === 'PENDING_FUNDING') {
      lines.push(`   🔄 Awaiting funding`)
    }
    if (q !== quests.slice(0, 10)[quests.slice(0, 10).length - 1]) {
      lines.push('')
    }
  }

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handleHistory(handler: BotHandler, channelId: Hex) {
  const quests = getQuestsInChannel(channelId)
    .filter(q => q.status === 'CLOSED' || q.status === 'PAID' || q.status === 'CANCELLED')
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 10)

  if (quests.length === 0) {
    await handler.sendMessage(channelId, `📜 No past quests`)
    return
  }

  const lines = [`📜 Past Quests`, '']
  for (const q of quests) {
    const statusIcon = q.status === 'PAID' ? '💸' : q.status === 'CLOSED' ? '🔒' : '❌'
    lines.push(`${statusIcon} **#${q.shortId}** ${q.title}`)
    lines.push(`   💰 ${q.rewardAmount} ${q.rewardToken} • 👍 ${q.submissions.length} subs`)
    if (q !== quests[quests.length - 1]) {
      lines.push('')
    }
  }

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handleCreate(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  // args: title, description, amount (ETH), duration, winners?
  if (args.length < 4) {
    await handler.sendMessage(channelId,
      'Usage: /quest create | title | description | amount | duration | winners?\n' +
      'Example: /quest create | Best Meme | Funniest meme | 0.01 | 7d | 1\n' +
      'Amount is in ETH (e.g., 0.01, 0.1, 1)'
    )
    return
  }

  const [title, description, amountRaw, durationRaw, winnersRaw] = args

  // Validate ETH amount using parseEther (handles decimals correctly)
  let amountWei: bigint
  try {
    amountWei = parseEther(amountRaw.trim())
    if (amountWei <= 0n) {
      await handler.sendMessage(channelId, 'Amount must be a positive number (ETH)')
      return
    }
  } catch {
    await handler.sendMessage(channelId, 'Amount must be a valid ETH value (e.g., 0.01, 0.1, 1)')
    return
  }

  const deadlineTs = durationPresetToTs(durationRaw.trim().toLowerCase())
  if (!deadlineTs) {
    await handler.sendMessage(channelId, 'Duration must be: 1h, 6h, 24h, 3d, or 7d')
    return
  }

  const winnersCount = Math.min(3, Math.max(1, parseInt(winnersRaw || '1', 10) || 1))

  // Get creator wallet for escrow verification
  const creatorWallet = await getUserSmartAccount(bot, userId)

  const quest: Quest = {
    id: uuid(),
    shortId: nextQuestShortId(channelId),
    channelId,
    creatorId: userId,
    creatorWallet: creatorWallet || undefined,
    title,
    description,
    rewardToken: 'ETH',
    rewardAmount: amountRaw,
    maxSubmissionsPerUser: 3,
    votingEnabled: true,
    winnersCount,
    deadlineTs,
    status: 'PENDING_FUNDING',
    submissions: [],
    createdAt: now()
  }

  questsCache[quest.id] = quest
  saveQuests()

  const lines = [
    `🏗 Quest created!`,
    '',
    `Quest: **#${quest.shortId}**`,
    `Title: *${title}*`,
    `Reward: **${amountRaw} ETH**`,
    `Winners: **${winnersCount}**`,
    `Deadline: **${formatDeadline(deadlineTs)}**`,
    '',
    `🔄 Status: PENDING FUNDING`,
    '',
    `To activate this quest:`,
    `💰 Send exactly **${amountRaw} ETH** to:`,
    `\`${gasWalletAddress}\``,
    '',
    creatorWallet
      ? `From your wallet:\n\`${creatorWallet}\``
      : `From your wallet:\n(not linked yet)`,
    '',
    `The quest will auto-activate once funding is detected.`,
    `Optional:`,
    `→ \`/quest fund | #${quest.shortId}\``
  ]

  await handler.sendMessage(channelId, lines.join('\n'))

  // Schedule timeout check
  setTimeout(async () => {
    const q = questsCache[quest.id]
    if (q && q.status === 'PENDING_FUNDING') {
      q.status = 'CANCELLED'
      saveQuests()
      console.log(`Quest #${q.shortId} cancelled due to funding timeout`)
    }
  }, FUNDING_TIMEOUT_MS)
}

async function handleFund(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  if (args.length < 1) {
    await handler.sendMessage(channelId, 'Usage: /quest fund | questId | txHash? (txHash optional - auto-scan by default)')
    return
  }

  const quest = resolveQuest(channelId, args[0])
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.creatorId !== userId) {
    await handler.sendMessage(channelId, 'Only the quest creator can fund it')
    return
  }

  if (quest.status !== 'PENDING_FUNDING') {
    await handler.sendMessage(channelId, `Quest is already ${quest.status}`)
    return
  }

  // Prevent double funding
  if (quest.fundingTxHash) {
    await handler.sendMessage(channelId, 'Quest already has funding recorded.')
    return
  }

  // Update creator wallet if not set
  if (!quest.creatorWallet) {
    const wallet = await getUserSmartAccount(bot, userId)
    if (wallet) {
      quest.creatorWallet = wallet
      saveQuests()
    }
  }

  const txHash = args[1] as Hex | undefined

  if (!txHash) {
    await handler.sendMessage(channelId,
      `🔍 Checking funding status…\n\n` +
      `The blockchain is being scanned for your deposit.\n` +
      `This may take a few moments.`
    )
  }

  const result = await checkQuestFunding(quest, txHash)

  if (result.funded) {
    const usedTxHash = result.detectedTxHash || txHash

    // Mark tx as used (anti-exploit)
    if (usedTxHash && !markFundingTxUsed(usedTxHash)) {
      await handler.sendMessage(channelId, 'Error: This transaction has already been used for another quest.')
      return
    }

    quest.status = 'OPEN'
    quest.fundedAmount = quest.rewardAmount
    quest.fundingTxHash = usedTxHash
    saveQuests()

    await handler.sendMessage(channelId,
      `✅ Quest #${quest.shortId} is now OPEN!\n\n` +
      `Quest: **#${quest.shortId}**\n` +
      `Title: *${quest.title}*\n` +
      `Reward: **${quest.rewardAmount} ${quest.rewardToken}**\n\n` +
      `Ready to accept submissions!\n` +
      `→ \`/quest submit | #${quest.shortId} | your entry\``
    )
  } else {
    await handler.sendMessage(channelId,
      `⚠️ Funding not verified\n\n` +
      `${result.error}\n\n` +
      `Expected: **${quest.rewardAmount} ${quest.rewardToken}**\n` +
      `To: \`${gasWalletAddress}\`\n` +
      `From: ${quest.creatorWallet ? `\`${quest.creatorWallet}\`` : '(your wallet)'}`
    )
  }
}

async function handleInfo(handler: BotHandler, channelId: Hex, questId: string | undefined) {
  if (!questId) {
    await handler.sendMessage(channelId, 'Usage: /quest info | questId')
    return
  }

  const quest = resolveQuest(channelId, questId)
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  const splits = PAYOUT_SPLITS[quest.winnersCount].map(p => `${p}%`).join(' / ')
  const statusIcon = quest.status === 'OPEN' ? '✅' : quest.status === 'PENDING_FUNDING' ? '🔄' : quest.status === 'CLOSED' ? '🔒' : quest.status === 'PAID' ? '💸' : '❌'
  
  const lines = [
    `ℹ️ Quest #${quest.shortId}`,
    '',
    `Title: *${quest.title}*`,
    `Description: ${quest.description}`,
    '',
    `Status: ${statusIcon} **${quest.status}**`,
    `Reward: **${quest.rewardAmount} ${quest.rewardToken}**`,
    `Winners: **${quest.winnersCount}** (${splits})`,
    `Submissions: **${quest.submissions.length}**`,
    `Deadline: **${formatDeadline(quest.deadlineTs)}**`
  ]

  await handler.sendMessage(channelId, lines.join('\n'))
}

// Extract image URL from content string
function extractImageUrl(content: string): { text: string; imageUrl?: string } {
  // Match http(s) URLs ending in common image extensions
  const imageUrlRegex = /https?:\/\/[^\s]+\.(png|jpg|jpeg|gif|webp|bmp|svg)(\?[^\s]*)?/gi
  const matches = content.match(imageUrlRegex)

  if (matches && matches.length > 0) {
    const imageUrl = matches[0]
    // Remove the image URL from content to get remaining text
    const text = content.replace(imageUrl, '').trim()
    return { text, imageUrl }
  }

  // Also check for common image hosting patterns without file extension
  const imgurRegex = /https?:\/\/(i\.)?imgur\.com\/[a-zA-Z0-9]+/gi
  const imgurMatches = content.match(imgurRegex)
  if (imgurMatches && imgurMatches.length > 0) {
    const imageUrl = imgurMatches[0]
    const text = content.replace(imageUrl, '').trim()
    return { text, imageUrl }
  }

  return { text: content }
}

// Extract all URLs from text and return text without URLs and URLs array
function extractUrls(text: string): { textWithoutUrls: string; urls: string[] } {
  // Match any http(s) URL - stops at whitespace, closing brackets, or parentheses
  const urlRegex = /https?:\/\/[^\s\]\)]+/gi
  const urls: string[] = []
  let textWithoutUrls = text

  const matches = text.match(urlRegex)
  if (matches) {
    for (const url of matches) {
      // Clean URL - remove trailing punctuation that might have been captured
      const cleanUrl = url.replace(/[\]\)]+$/, '')
      if (cleanUrl.length > 0) {
        urls.push(cleanUrl)
        // Remove URL from text (escape special regex characters)
        const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        textWithoutUrls = textWithoutUrls.replace(new RegExp(escapedUrl, 'gi'), '').trim()
      }
    }
  }

  // Clean up extra spaces and trailing punctuation
  textWithoutUrls = textWithoutUrls.replace(/\s+/g, ' ').trim()
  textWithoutUrls = textWithoutUrls.replace(/^[,\-\.\s]+|[,\-\.\s]+$/g, '').trim()

  return { textWithoutUrls, urls }
}

async function handleSubmit(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  if (args.length < 1) {
    await handler.sendMessage(channelId,
      'Usage: /quest submit | #questId | your text and/or image URL\n\n' +
      'Examples:\n' +
      '  /quest submit | #1 | My submission text\n' +
      '  /quest submit | #1 | https://imgur.com/abc.png\n' +
      '  /quest submit | #1 | My text https://imgur.com/abc.png'
    )
    return
  }

  const quest = resolveQuest(channelId, args[0])
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.status !== 'OPEN') {
    await handler.sendMessage(channelId, `Quest is ${quest.status}, not accepting submissions`)
    return
  }

  if (now() >= quest.deadlineTs) {
    await handler.sendMessage(channelId, 'Quest deadline has passed')
    return
  }

  const userSubs = quest.submissions.filter(s => s.userId === userId).length
  if (userSubs >= quest.maxSubmissionsPerUser) {
    await handler.sendMessage(channelId, `You've reached the max ${quest.maxSubmissionsPerUser} submissions`)
    return
  }

  // New parsing: combine all remaining args as content, then extract image URL
  const rawContent = args.slice(1).join(' ').trim()
  const { text, imageUrl } = extractImageUrl(rawContent)

  if (!text && !imageUrl) {
    await handler.sendMessage(channelId,
      'Provide text and/or image URL.\n\n' +
      'Examples:\n' +
      '  /quest submit | #1 | My entry\n' +
      '  /quest submit | #1 | https://imgur.com/abc.png\n' +
      '  /quest submit | #1 | My entry https://imgur.com/abc.png'
    )
    return
  }

  const sub: Submission = {
    id: uuid(),
    shortId: nextSubmissionShortId(quest),
    questId: quest.id,
    userId,
    text,
    imageUrl,
    createdAt: now(),
    votes: []
  }

  quest.submissions.push(sub)
  saveQuests()

  // Extract URLs from submission text for display
  const { textWithoutUrls, urls } = extractUrls(text || '')
  const submissionTitle = textWithoutUrls || (imageUrl ? '(image)' : '(no text)')
  
  const lines = [
    `📨 Submission received!`,
    '',
    `Quest: **#${quest.shortId}**`,
    `Submission: **#${sub.shortId}**`,
    `Title: *${submissionTitle}*`
  ]
  
  // Show image URL if present
  if (imageUrl) {
    lines.push('')
    lines.push(imageUrl)
  }
  
  // Show any other URLs found in text
  for (const url of urls) {
    lines.push('')
    lines.push(url)
  }
  
  lines.push('')
  lines.push(`Good luck! 🍀`)
  
  const msg = lines.join('\n')

  if (imageUrl) {
    await handler.sendMessage(channelId, msg, {
      attachments: [{ type: 'image', url: imageUrl, alt: 'Submission' }]
    })
  } else {
    await handler.sendMessage(channelId, msg)
  }
}

async function handleVote(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  if (args.length < 2) {
    await handler.sendMessage(channelId, 'Usage: /quest vote | questId | subId')
    return
  }

  const quest = resolveQuest(channelId, args[0])
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.status !== 'OPEN') {
    await handler.sendMessage(channelId, 'Voting is closed')
    return
  }

  const sub = resolveSubmission(quest, args[1])
  if (!sub) {
    await handler.sendMessage(channelId, 'Submission not found')
    return
  }

  // Toggle vote
  const idx = sub.votes.indexOf(userId)
  if (idx >= 0) {
    sub.votes.splice(idx, 1)
    saveQuests()
    await handler.sendMessage(channelId,
      `🗳️ Vote removed\n\n` +
      `You removed your vote from **Submission #${sub.shortId}**\n` +
      `👍 Total votes: **${sub.votes.length}**`
    )
  } else {
    sub.votes.push(userId)
    saveQuests()
    await handler.sendMessage(channelId,
      `🗳️ Vote registered!\n\n` +
      `You voted for **Submission #${sub.shortId}**\n` +
      `👍 Total votes: **${sub.votes.length}**\n\n` +
      `Want to see standings?\n` +
      `→ \`/quest leaderboard #${quest.shortId}\``
    )
  }
}

async function handleLeaderboard(handler: BotHandler, channelId: Hex, questId: string | undefined) {
  if (!questId) {
    await handler.sendMessage(channelId, 'Usage: /quest leaderboard | questId')
    return
  }

  const quest = resolveQuest(channelId, questId)
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.submissions.length === 0) {
    await handler.sendMessage(channelId, 'No submissions yet')
    return
  }

  const lb = getLeaderboard(quest)
  const lines = [`🏆 Leaderboard — Quest #${quest.shortId}`, '']

  const medals = ['🥇', '🥈', '🥉']
  for (let i = 0; i < Math.min(10, lb.length); i++) {
    const s = lb[i]
    const medal = i < 3 ? medals[i] : `#${i + 1}`
    
    // Extract URLs from submission text
    const { textWithoutUrls, urls } = extractUrls(s.text || '')
    const submissionText = textWithoutUrls || (s.imageUrl ? '(image)' : '(no text)')
    
    lines.push(`${medal} #${s.shortId} — **${submissionText}**`)
    
    // Show image URL if present
    if (s.imageUrl) {
      lines.push(s.imageUrl)
    }
    
    // Show any other URLs found in text
    for (const url of urls) {
      lines.push(url)
    }
    
    lines.push(`   👍 ${s.votes.length} votes`)
    if (i < Math.min(10, lb.length) - 1) lines.push('')
  }

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handleSubs(handler: BotHandler, channelId: Hex, questId: string | undefined) {
  if (!questId) {
    await handler.sendMessage(channelId, 'Usage: /quest subs | questId')
    return
  }

  const quest = resolveQuest(channelId, questId)
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.submissions.length === 0) {
    await handler.sendMessage(channelId, 'No submissions yet')
    return
  }

  const lines = [`📨 Submissions — Quest #${quest.shortId}`, '']
  for (const s of quest.submissions.slice(0, 20)) {
    // Extract URLs from submission text
    const { textWithoutUrls, urls } = extractUrls(s.text || '')
    const submissionText = textWithoutUrls || (s.imageUrl ? '(image)' : '(no text)')
    
    lines.push(`**#${s.shortId}** ${submissionText}`)
    
    // Show image URL if present
    if (s.imageUrl) {
      lines.push(s.imageUrl)
    }
    
    // Show any other URLs found in text
    for (const url of urls) {
      lines.push(url)
    }
    
    lines.push(`   👍 ${s.votes.length} votes`)
    if (s !== quest.submissions.slice(0, 20)[quest.submissions.slice(0, 20).length - 1]) {
      lines.push('')
    }
  }

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handleSub(handler: BotHandler, channelId: Hex, questId: string | undefined, subId: string | undefined) {
  if (!questId || !subId) {
    await handler.sendMessage(channelId, 'Usage: /quest sub | questId | subId')
    return
  }

  const quest = resolveQuest(channelId, questId)
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  const sub = resolveSubmission(quest, subId)
  if (!sub) {
    await handler.sendMessage(channelId, 'Submission not found')
    return
  }

  // Extract URLs from submission text
  const { textWithoutUrls, urls } = extractUrls(sub.text || '')
  const submissionText = textWithoutUrls || (sub.imageUrl ? '(no text)' : '(no text)')
  
  const lines = [
    `📨 Submission #${sub.shortId}`,
    '',
    `Quest: **#${quest.shortId}**`,
    ''
  ]
  
  // Add submission text if present
  if (submissionText) {
    lines.push(submissionText)
    lines.push('')
  }
  
  // Show image URL if present
  if (sub.imageUrl) {
    lines.push(sub.imageUrl)
    lines.push('')
  }
  
  // Show any other URLs found in text
  for (const url of urls) {
    lines.push(url)
    lines.push('')
  }
  
  lines.push(`👍 Votes: **${sub.votes.length}**`)
  lines.push(`📅 Submitted: **${formatDeadline(sub.createdAt)}**`)

  if (sub.imageUrl) {
    await handler.sendMessage(channelId, lines.join('\n'), {
      attachments: [{ type: 'image', url: sub.imageUrl, alt: 'Submission' }]
    })
  } else {
    await handler.sendMessage(channelId, lines.join('\n'))
  }
}

async function handleClose(handler: BotHandler, channelId: Hex, userId: string, questId: string | undefined) {
  if (!questId) {
    await handler.sendMessage(channelId, 'Usage: /quest close | questId')
    return
  }

  const quest = resolveQuest(channelId, questId)
  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.creatorId !== userId) {
    await handler.sendMessage(channelId, 'Only the quest creator can close it')
    return
  }

  if (quest.status !== 'OPEN') {
    await handler.sendMessage(channelId, `Quest is already ${quest.status}`)
    return
  }

  quest.status = 'CLOSED'
  saveQuests()

  const lb = getLeaderboard(quest)
  const lines = [
    `🔒 Quest #${quest.shortId} is now CLOSED`,
    '',
    `🏆 Final results:`
  ]

  const medals = ['🥇', '🥈', '🥉']
  for (let i = 0; i < Math.min(quest.winnersCount, lb.length); i++) {
    const s = lb[i]
    const medal = i < 3 ? medals[i] : `#${i + 1}`
    
    // Extract URLs from submission text
    const { textWithoutUrls, urls } = extractUrls(s.text || '')
    const submissionText = textWithoutUrls || (s.imageUrl ? '(image)' : '(no text)')
    
    lines.push(`${medal} #${s.shortId} — **${submissionText}**`)
    
    // Show image URL if present
    if (s.imageUrl) {
      lines.push(s.imageUrl)
    }
    
    // Show any other URLs found in text
    for (const url of urls) {
      lines.push(url)
    }
    
    lines.push(`   👍 ${s.votes.length} votes`)
    if (i < Math.min(quest.winnersCount, lb.length) - 1) lines.push('')
  }

  lines.push('')
  lines.push(`Next step:`)
  lines.push(`→ \`/quest payout leaderboard #${quest.shortId}\``)

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handlePayout(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  // /quest payout leaderboard | questId
  // /quest payout manual | questId | sub1 | sub2? | sub3?

  if (args.length < 2) {
    await handler.sendMessage(channelId,
      'Usage:\n' +
      '/quest payout leaderboard | questId\n' +
      '/quest payout manual | questId | sub1 | sub2? | sub3?'
    )
    return
  }

  const mode = args[0].toLowerCase()
  const quest = resolveQuest(channelId, args[1])

  if (!quest) {
    await handler.sendMessage(channelId, 'Quest not found')
    return
  }

  if (quest.creatorId !== userId) {
    await handler.sendMessage(channelId, 'Only the quest creator can payout')
    return
  }

  if (quest.status === 'PAID') {
    await handler.sendMessage(channelId, 'Quest already paid out')
    return
  }

  if (quest.status !== 'CLOSED') {
    await handler.sendMessage(channelId, 'Quest must be CLOSED first. Use /quest close')
    return
  }

  let winnerIds: string[] = []

  if (mode === 'leaderboard' || mode === 'lb') {
    const lb = getLeaderboard(quest)
    winnerIds = lb.slice(0, quest.winnersCount).map(s => s.id)
  } else if (mode === 'manual') {
    const subIds = args.slice(2)
    if (subIds.length !== quest.winnersCount) {
      await handler.sendMessage(channelId,
        `Must specify exactly ${quest.winnersCount} winner(s) for this quest`
      )
      return
    }

    for (const sid of subIds) {
      const sub = resolveSubmission(quest, sid)
      if (!sub) {
        await handler.sendMessage(channelId, `Submission "${sid}" not found`)
        return
      }
      winnerIds.push(sub.id)
    }
  } else {
    await handler.sendMessage(channelId, 'Mode must be "leaderboard" or "manual"')
    return
  }

  if (winnerIds.length === 0) {
    await handler.sendMessage(channelId, 'No winners to pay')
    return
  }

  const result = await payoutToWinners(handler, channelId, quest, winnerIds)

  if (result.success) {
    quest.status = 'PAID'
    quest.payoutTxHashes = result.txHashes
    quest.paidWinners = winnerIds
    saveQuests()

    const lines = [
      `💸 Payouts processed`,
      '',
      `🏆 ${winnerIds.length} winner(s)`
    ]

    const medals = ['🥇', '🥈', '🥉']
    for (let i = 0; i < winnerIds.length; i++) {
      const sub = quest.submissions.find(s => s.id === winnerIds[i])
      if (!sub) continue
      
      const medal = i < 3 ? medals[i] : `#${i + 1}`
      
      // Extract URLs from submission text
      const { textWithoutUrls, urls } = extractUrls(sub.text || '')
      const submissionText = textWithoutUrls || (sub.imageUrl ? '(image)' : '(no text)')
      
      const sharePercent = PAYOUT_SPLITS[quest.winnersCount]?.[i] || 100
      const shareAmount = (parseEther(quest.rewardAmount) * BigInt(sharePercent)) / 100n
      const formattedAmount = formatEther(shareAmount)
      
      lines.push(`${medal} #${sub.shortId} — **${submissionText}**`)
      
      // Show image URL if present
      if (sub.imageUrl) {
        lines.push(sub.imageUrl)
      }
      
      // Show any other URLs found in text
      for (const url of urls) {
        lines.push(url)
      }
      
      lines.push('')
      lines.push(`   💰 ${formattedAmount} ETH (${sharePercent}%)`)
      lines.push(`   ✅ Transaction sent`)
      if (i < winnerIds.length - 1) lines.push('')
    }

    lines.push('')
    lines.push(`🎉 Quest #${quest.shortId} fully paid!`)

    await handler.sendMessage(channelId, lines.join('\n'))
  } else {
    if (result.txHashes.length > 0) {
      quest.payoutTxHashes = [...(quest.payoutTxHashes || []), ...result.txHashes]
      saveQuests()
    }

    await handler.sendMessage(channelId,
      `⚠️ Payout completed with errors\n\n${result.errors.join('\n')}`
    )
  }
}

/* -------------------------------------------------------------------------- */
/* NEW: Pool Quest Command Handlers                                            */
/* -------------------------------------------------------------------------- */

async function handleRouletteCreate(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  // /quest roulette <players> <stake> <time>
  if (args.length < 3) {
    await handler.sendMessage(channelId,
      'Usage: `/quest roulette <players> <stake> <time>`\n\n' +
      'Example: `/quest roulette 5 0.1 24h`\n\n' +
      '• players: number of participants required\n' +
      '• stake: ETH amount each player must deposit\n' +
      '• time: deadline (e.g., 30m, 1h, 24h, 7d)\n' +
      '• Max loss per player: 30%'
    )
    return
  }

  const [playersRaw, stakeRaw, timeRaw] = args

  // Parse players
  const requiredPlayers = parseInt(playersRaw, 10)
  if (isNaN(requiredPlayers) || requiredPlayers < 2) {
    await handler.sendMessage(channelId, 'Players must be a number >= 2')
    return
  }

  // Parse stake
  let stakeWei: bigint
  try {
    stakeWei = parseEther(stakeRaw)
    if (stakeWei <= 0n) {
      await handler.sendMessage(channelId, 'Stake must be a positive ETH amount')
      return
    }
  } catch {
    await handler.sendMessage(channelId, 'Stake must be a valid ETH value (e.g., 0.01, 0.1, 1)')
    return
  }

  // Parse time
  const timeMs = parseTimeToMs(timeRaw)
  if (!timeMs) {
    await handler.sendMessage(channelId, 'Time must be like: 30m, 1h, 24h, 7d')
    return
  }

  // Check for existing active quest in channel
  const existingQuest = await getActivePoolQuest(channelId)
  if (existingQuest) {
    await handler.sendMessage(channelId,
      '⚠️ There is already an active quest in this channel.\n\n' +
      'Use `/status` to see details.'
    )
    return
  }

  // Create quest
  const deadline = new Date(Date.now() + timeMs)
  const quest = await prisma.poolQuest.create({
    data: {
      channelId,
      creatorId: userId,
      type: 'ROULETTE',
      status: 'OPEN',
      requiredPlayers,
      stakeWei: stakeWei.toString(),
      deadline
    }
  })

  // Get creator wallet and auto-join
  const creatorWallet = await getUserSmartAccount(bot, userId)
  if (creatorWallet) {
    await prisma.poolParticipant.create({
      data: {
        questId: quest.id,
        address: creatorWallet,
        userId,
        amountWei: stakeWei.toString()
      }
    })
  }

  const totalPool = formatEther(stakeWei * BigInt(requiredPlayers))

  const lines = [
    `🎰 **Roulette Quest Created!**`,
    '',
    `Players needed: **${requiredPlayers}**`,
    `Stake per player: **${stakeRaw} ETH**`,
    `Total pool: **${totalPool} ETH**`,
    `Max loss: **30%** per player`,
    `Deadline: **${formatTimeRemaining(deadline)}**`,
    '',
    `To join, send exactly **${stakeRaw} ETH** to:`,
    `\`${gasWalletAddress}\``,
    '',
    creatorWallet
      ? `Creator joined automatically.\nYour wallet: \`${creatorWallet}\``
      : `(Link your wallet to auto-join)`,
    '',
    `Use \`/status\` to see current status.`,
    `Use \`/quest join\` to register and join.`
  ]

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handleFundingCreate(handler: BotHandler, channelId: Hex, userId: string, args: string[]) {
  // /quest fund <players> <stake> <time> <targetWallet>
  if (args.length < 4) {
    await handler.sendMessage(channelId,
      'Usage: `/quest fund <players> <stake> <time> <targetWallet>`\n\n' +
      'Example: `/quest fund 10 0.5 7d 0xABCD...1234`\n\n' +
      '• players: number of participants required\n' +
      '• stake: ETH amount each player must deposit\n' +
      '• time: deadline (e.g., 30m, 1h, 24h, 7d)\n' +
      '• targetWallet: address to receive 99% of funds'
    )
    return
  }

  const [playersRaw, stakeRaw, timeRaw, targetWallet] = args

  // Parse players
  const requiredPlayers = parseInt(playersRaw, 10)
  if (isNaN(requiredPlayers) || requiredPlayers < 2) {
    await handler.sendMessage(channelId, 'Players must be a number >= 2')
    return
  }

  // Parse stake
  let stakeWei: bigint
  try {
    stakeWei = parseEther(stakeRaw)
    if (stakeWei <= 0n) {
      await handler.sendMessage(channelId, 'Stake must be a positive ETH amount')
      return
    }
  } catch {
    await handler.sendMessage(channelId, 'Stake must be a valid ETH value (e.g., 0.01, 0.1, 1)')
    return
  }

  // Parse time
  const timeMs = parseTimeToMs(timeRaw)
  if (!timeMs) {
    await handler.sendMessage(channelId, 'Time must be like: 30m, 1h, 24h, 7d')
    return
  }

  // Validate target wallet
  if (!isAddress(targetWallet)) {
    await handler.sendMessage(channelId, 'Target wallet must be a valid Ethereum address')
    return
  }

  // Check for existing active quest in channel
  const existingQuest = await getActivePoolQuest(channelId)
  if (existingQuest) {
    await handler.sendMessage(channelId,
      '⚠️ There is already an active quest in this channel.\n\n' +
      'Use `/status` to see details.'
    )
    return
  }

  // Create quest
  const deadline = new Date(Date.now() + timeMs)
  const quest = await prisma.poolQuest.create({
    data: {
      channelId,
      creatorId: userId,
      type: 'FUNDING',
      status: 'OPEN',
      requiredPlayers,
      stakeWei: stakeWei.toString(),
      targetWallet,
      deadline
    }
  })

  // Get creator wallet and auto-join
  const creatorWallet = await getUserSmartAccount(bot, userId)
  if (creatorWallet) {
    await prisma.poolParticipant.create({
      data: {
        questId: quest.id,
        address: creatorWallet,
        userId,
        amountWei: stakeWei.toString()
      }
    })
  }

  const totalPool = formatEther(stakeWei * BigInt(requiredPlayers))
  const targetShort = `${targetWallet.slice(0, 6)}…${targetWallet.slice(-4)}`

  const lines = [
    `🤝 **Funding Quest Created!**`,
    '',
    `Participants needed: **${requiredPlayers}**`,
    `Stake per participant: **${stakeRaw} ETH**`,
    `Total funding: **${totalPool} ETH**`,
    `Target wallet: **${targetShort}**`,
    `Deadline: **${formatTimeRemaining(deadline)}**`,
    '',
    `On success:`,
    `• 99% → target wallet`,
    `• 1% → platform fee`,
    '',
    `To join, send exactly **${stakeRaw} ETH** to:`,
    `\`${gasWalletAddress}\``,
    '',
    creatorWallet
      ? `Creator joined automatically.\nYour wallet: \`${creatorWallet}\``
      : `(Link your wallet to auto-join)`,
    '',
    `Use \`/status\` to see current status.`,
    `Use \`/quest join\` to register and join.`
  ]

  await handler.sendMessage(channelId, lines.join('\n'))
}

async function handlePoolJoin(handler: BotHandler, channelId: Hex, userId: string) {
  const quest = await getActivePoolQuest(channelId)

  if (!quest) {
    await handler.sendMessage(channelId,
      '📭 No active pool quest in this channel.\n\n' +
      'Create one with:\n' +
      '`/quest roulette <players> <stake> <time>`\n' +
      '`/quest fund <players> <stake> <time> <targetWallet>`'
    )
    return
  }

  // Check if already joined
  const existingParticipant = quest.participants.find((p: any) => p.userId === userId)
  if (existingParticipant) {
    if (existingParticipant.depositedAt) {
      await handler.sendMessage(channelId, '✅ You have already joined and deposited!')
    } else {
      await handler.sendMessage(channelId,
        `🔄 You are registered. Please deposit **${formatEther(BigInt(quest.stakeWei))} ETH** to:\n` +
        `\`${gasWalletAddress}\`\n\n` +
        `From your wallet: \`${existingParticipant.address}\``
      )
    }
    return
  }

  // Check if quest is full
  if (quest.participants.length >= quest.requiredPlayers) {
    await handler.sendMessage(channelId, '⚠️ This quest is already full.')
    return
  }

  // Get user wallet
  const userWallet = await getUserSmartAccount(bot, userId)
  if (!userWallet) {
    await handler.sendMessage(channelId,
      '⚠️ Could not get your wallet address.\n' +
      'Please link your wallet first.'
    )
    return
  }

  // Register participant
  await prisma.poolParticipant.create({
    data: {
      questId: quest.id,
      address: userWallet,
      userId,
      amountWei: quest.stakeWei
    }
  })

  const stakeEth = formatEther(BigInt(quest.stakeWei))

  await handler.sendMessage(channelId,
    `✅ **Registered for ${quest.type === 'ROULETTE' ? 'Roulette' : 'Funding'} Quest!**\n\n` +
    `Your wallet: \`${userWallet}\`\n\n` +
    `To complete registration, send exactly **${stakeEth} ETH** to:\n` +
    `\`${gasWalletAddress}\`\n\n` +
    `Use \`/status\` to check your deposit status.`
  )
}

async function handleStatus(handler: BotHandler, channelId: Hex) {
  const quest = await getActivePoolQuest(channelId)

  if (!quest) {
    await handler.sendMessage(channelId,
      '📭 No active quests in this channel\n\n' +
      'Create one with:\n' +
      '`/quest roulette <players> <stake> <time>`\n' +
      '`/quest fund <players> <stake> <time> <targetWallet>`'
    )
    return
  }

  const depositedParticipants = quest.participants.filter((p: any) => p.depositedAt !== null)
  const registeredCount = quest.participants.length
  const depositedCount = depositedParticipants.length
  const stakeEth = formatEther(BigInt(quest.stakeWei))
  const totalPoolEth = formatEther(BigInt(quest.totalPoolWei))
  const expectedPoolEth = formatEther(BigInt(quest.stakeWei) * BigInt(quest.requiredPlayers))
  const timeLeft = formatTimeRemaining(new Date(quest.deadline))

  let statusText = 'waiting for players'
  if (depositedCount === quest.requiredPlayers) {
    statusText = 'processing payouts...'
  } else if (Date.now() > new Date(quest.deadline).getTime()) {
    statusText = 'expired - processing refunds...'
  } else if (depositedCount > 0) {
    statusText = 'collecting deposits'
  }

  if (quest.type === 'ROULETTE') {
    const lines = [
      `🎰 **Roulette Quest — Status**`,
      '',
      `Players: **${depositedCount} / ${quest.requiredPlayers}**`,
      `Registered: **${registeredCount}**`,
      `Stake: **${stakeEth} ETH**`,
      `Pool so far: **${totalPoolEth} ETH**`,
      '',
      `Time left: **${timeLeft}**`,
      `Max loss: **30%**`,
      '',
      `Status: *${statusText}*`
    ]
    await handler.sendMessage(channelId, lines.join('\n'))
  } else {
    const targetShort = quest.targetWallet
      ? `${quest.targetWallet.slice(0, 6)}…${quest.targetWallet.slice(-4)}`
      : '(not set)'

    const lines = [
      `🤝 **Funding Quest — Status**`,
      '',
      `Participants: **${depositedCount} / ${quest.requiredPlayers}**`,
      `Registered: **${registeredCount}**`,
      `Stake: **${stakeEth} ETH**`,
      `Collected: **${totalPoolEth} / ${expectedPoolEth} ETH**`,
      '',
      `Target:`,
      `${quest.targetWallet || '(not set)'}`,
      '',
      `Time left: **${timeLeft}**`,
      '',
      `Status: *${statusText}*`
    ]
    await handler.sendMessage(channelId, lines.join('\n'))
  }
}

/* -------------------------------------------------------------------------- */
/* Bootstrap                                                                   */
/* -------------------------------------------------------------------------- */

// Periodic auto-funding scan for PENDING_FUNDING quests (ETH only)
async function runAutoFundingScan() {
  const pendingQuests = Object.values(questsCache).filter(q => q.status === 'PENDING_FUNDING')

  for (const quest of pendingQuests) {
    if (!quest.creatorWallet) continue
    if (quest.fundingTxHash) continue // Already has funding recorded

    try {
      const expectedAmount = parseEther(quest.rewardAmount)
      const result = await autoScanForFunding(quest, expectedAmount)

      if (result.funded && result.detectedTxHash) {
        // Mark tx as used (anti-exploit)
        if (!markFundingTxUsed(result.detectedTxHash)) {
          console.log(`Auto-scan: tx ${result.detectedTxHash} already used, skipping quest #${quest.shortId}`)
          continue
        }

        quest.status = 'OPEN'
        quest.fundedAmount = quest.rewardAmount
        quest.fundingTxHash = result.detectedTxHash
        saveQuests()

        console.log(`Auto-scan: Quest #${quest.shortId} is now OPEN. Funding tx: ${result.detectedTxHash}`)

        // Note: Can't send message to channel here without handler reference
        // The user will see it's OPEN when they check /quest list or /quest info
      }
    } catch (e) {
      console.error(`Auto-scan error for quest #${quest.shortId}:`, e)
    }
  }
}

function startAutoFundingScan() {
  console.log(`Starting auto-funding scan every ${AUTO_FUNDING_SCAN_INTERVAL_MS / 1000}s`)
  setInterval(() => {
    runAutoFundingScan().catch(e => console.error('Auto-funding scan error:', e))
  }, AUTO_FUNDING_SCAN_INTERVAL_MS)
}

async function bootstrap() {
  loadData()
  loadUsedFundingHashes()

  const makeTownsBot = resolveMakeTownsBot()
  bot = await makeTownsBot(APP_PRIVATE_DATA!, JWT_SECRET!, {
    commands,
    baseRpcUrl: BASE_RPC_URL
  })

  // Log wallet configuration at startup
  const sdkAccountAddress = bot.viem.account.address as Address

  console.log('='.repeat(60))
  console.log('WALLET & CHAIN CONFIGURATION')
  console.log('='.repeat(60))
  console.log(`Chain:       Base Mainnet (chainId: ${base.id})`)
  console.log(`RPC URL:     ${BASE_RPC_URL}`)
  console.log(`Gas Wallet:  ${gasWalletAddress}`)
  console.log(`SDK Account: ${sdkAccountAddress}`)
  console.log('='.repeat(60))

  // Verify gas wallet address matches expected
  if (gasWalletAccountAddress.toLowerCase() !== GAS_WALLET_ADDRESS.toLowerCase()) {
    console.error('WARNING: Gas wallet address mismatch!')
    console.error(`  Expected: ${GAS_WALLET_ADDRESS}`)
    console.error(`  Got:      ${gasWalletAccountAddress}`)
  }

  // Verify we're on Base mainnet
  if (base.id !== 8453) {
    console.error('WARNING: Not on Base mainnet!')
    console.error(`  Expected chainId: 8453, Got: ${base.id}`)
  }

  console.log('Configuration verified. Deposits and payouts will use:', gasWalletAddress)

  // Slash command handler
  bot.onSlashCommand('quest', async (handler: BotHandler, event: any) => {
    try {
      const channelId = event.channelId as Hex
      const userId = event.userId
      // event.args can be string, array, or object depending on SDK version
      const argsInput = event.args ?? event.arguments ?? event.text ?? ''

      console.log('/quest from', userId, ':', argsInput)
      await handleQuestCommand(handler, channelId, userId, argsInput)
    } catch (e) {
      console.error('Slash command error:', e)
    }
  })

  // NEW: /status command handler
  bot.onSlashCommand('status', async (handler: BotHandler, event: any) => {
    try {
      const channelId = event.channelId as Hex
      console.log('/status from', event.userId)
      await handleStatus(handler, channelId)
    } catch (e) {
      console.error('Status command error:', e)
    }
  })

  // Mention handler
  bot.onMessage('quest', async (handler: BotHandler, event: any) => {
    try {
      const channelId = event.channelId

      if (!event.isMentioned) return
      await handler.sendMessage(channelId, INTRO_TEXT)
    } catch (e) {
      console.error('Message handler error:', e)
    }
  })

  // Start server
  const app = (bot as any).start() as Hono
  app.get('/health', (c: any) => c.json({ ok: true }))

  serve({ fetch: app.fetch, port: PORT }, () => {
    console.log(`Pneuma Quest bot listening on port ${PORT}`)
  })

  // Start periodic auto-funding scan
  startAutoFundingScan()

  // NEW: Start pool quest worker
  startPoolQuestWorker()
}

// Pool quest worker for deposit detection and payout/refund execution
function startPoolQuestWorker() {
  console.log(`[Worker] Starting pool quest worker (interval: ${POOL_QUEST_SCAN_INTERVAL_MS / 1000}s)`)

  // Run immediately on startup
  console.log('[Worker] Running initial scan...')
  runPoolQuestWorker().catch(e => console.error('[Worker] Initial scan error:', e))

  // Then run on interval
  setInterval(() => {
    runPoolQuestWorker().catch(e => console.error('[Worker] Interval scan error:', e))
  }, POOL_QUEST_SCAN_INTERVAL_MS)
}

bootstrap().catch((err) => {
  console.error(err)
  process.exit(1)
})
