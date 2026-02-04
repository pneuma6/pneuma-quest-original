# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## Build and Run Commands

- npm run build
  Generates Prisma client, compiles TypeScript, bundles with esbuild to `dist/index.cjs`, and copies `olm.wasm` to `dist/`.

- npm run start
  Runs the bundled bot using Node.js (`dist/index.cjs`).

- npm run db:generate
  Generates Prisma client.

- npm run db:migrate
  Deploys pending Prisma migrations.

- npm run db:push
  Pushes schema changes directly to database (dev only).

The project uses TypeScript with ES modules (NodeNext), bundled to CommonJS with a CJS-compatible banner that defines `import_meta_url` using `require('url').pathToFileURL(__filename).href`.

No test framework is configured.

---

## Deployment Environment

- The project is deployed to a Linux environment (Render).
- Node.js runtime is used.
- The runtime expects files to exist exactly as referenced in `package.json` start scripts.
- Build output is `dist/index.cjs` (CommonJS bundle).

---

## Environment Variables

### Required

- APP_PRIVATE_DATA 
 Towns Bot SDK private data.

- JWT_SECRET 
 Secret used for JWT authentication.

- TREASURY_PRIVATE_KEY
 Private key for the gas wallet (must match GAS_WALLET_ADDRESS).
 Used for all ETH deposits and payouts. Same wallet as HypePool.
 Must be kept secure.

- DATABASE_URL
 PostgreSQL connection URL (Render Postgres).
 Example: `postgresql://user:password@host:5432/database?sslmode=require`

### Optional

- BASE_RPC_URL
 Base network RPC URL (default: https://mainnet.base.org).

- PORT
 HTTP server port (default: 5123).

---

## Architecture Overview

This is a single-file bot application (`src/index.ts`) that runs on the Towns protocol (Base network).
The bot manages community quests with crypto rewards.

### Data Storage

- **Legacy quests** (submission-based): In-memory with JSON file persistence
- **Pool quests** (roulette/funding): Prisma with PostgreSQL (Render Postgres)

### Wallet Model (same as HypePool)

- All funds stored in single gas wallet: `0x27ed7D46a81EAAbE3416796b4F021a6043663D2e`
- Controlled by `TREASURY_PRIVATE_KEY` environment variable
- Used for: deposits, payouts, refunds, platform fees

---

## Core Components

### Data Model (in-memory)

- Quest  
  Stores quest metadata, reward info, deadline, limits, and submissions.

- Submission  
  User submissions containing text and optional image, with vote tracking  
  (votes are stored as `Set<string>`).

- CreateQuestSession / SubmitSession  
  Wizard state objects for multi-step form-based flows.

---

### SDK Integration

- Uses `@towns-protocol/bot` SDK.
- Uses dynamic function resolution (`resolveMakeTownsBot`) to handle varying SDK export patterns.
- Registers the `/quest` slash command.
- Handles interaction responses through the SDK.

---

### HTTP Server

Exposes the following endpoints:

- `/health`
- `/.well-known/agent-metadata.json`
- `/webhook`

---

### UI Flow

- All user interaction is form-based (buttons and text inputs).
- Multi-step wizard for quest creation:
  - title → description → token → amount → deadline → limits → voting → confirm
- Submission flow:
  - text → optional image → confirm

---

### Blockchain Integration

- Uses `viem` for Base network transactions.
- Supports ETH payouts only (no ERC20 tokens).
- Quest creators manually trigger payouts to winning submissions.
- All funds stored and paid from gas wallet (same as HypePool).
- Funding detection works for both direct transfers and internal transactions via balance delta checking.

---

## Pool Quests (NEW)

### Roulette Quest

Command: `/quest roulette <players> <stake> <time>`

Rules:
- Required players = `players`
- Each deposits `stake` ETH to gas wallet
- Max loss per player = 30%
- Deadline = now + `time`

On success:
- totalPool = players × stake
- fee = 1% (sent to platform wallet)
- Each player receives: minReturn (70%) + random share of variance pool
- Mark `payoutsDone = true`, status = COMPLETED

On failure (timeout):
- Refund 100% to all participants
- No fee, status = FAILED, `refundsDone = true`

### Funding Quest

Command: `/quest fund <players> <stake> <time> <targetWallet>`

Rules:
- Required players = `players`
- Each deposits `stake` ETH to gas wallet
- Target wallet fixed at creation

On success:
- 99% → targetWallet
- 1% → platform wallet
- Mark `payoutsDone = true`, status = COMPLETED

On failure (timeout):
- Refund all deposits
- No fee, status = FAILED, `refundsDone = true`

### Platform Fee

- 1% fee taken ONLY on successful completion
- Sent to: `0xA06F71206DB37A7270662aADe1E6f3Db7dc3D3f0`
- No fee on refunds/failures

### Safety Features

- Idempotent payouts/refunds via flags: `payoutsDone`, `refundsDone`
- All transfers store `txHash` for audit
- Sanity check: total payout ≤ pool before execution

---

## Coding Preferences

- Prefer minimal, targeted fixes.
- Do NOT rewrite architecture unless explicitly asked.
- Avoid unnecessary refactoring.
- Focus on correctness, runtime safety, and deployment stability.
- Explain errors clearly and concretely.
- When suggesting fixes, explain WHY the issue happens.

---

## Constraints

- Do not change build or start commands unless explicitly requested.
- Prefer fixing configuration mismatches over changing application logic.
- Avoid introducing new tools or frameworks unless required.

---

## Expected Help Style

- Identify the exact root cause of issues.
- Point to the exact file and line/config responsible.
- Suggest the smallest possible fix that resolves the problem.
