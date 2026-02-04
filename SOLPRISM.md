# SOLPRISM Integration

**Verifiable onchain reasoning for every AgentPay payment.**

[SOLPRISM](https://www.solprism.app/) adds commit-reveal reasoning verification to AgentPay. Before any payment is executed, the agent commits a hash of its reasoning onchain. After the payment, the full reasoning is revealed. Anyone can verify that the agent's stated reasoning was locked in *before* the money moved.

**Program ID:** `CZcvoryaQNrtZ3qb3gC1h9opcYpzEP1D9Mu1RVwFQeBu`

## Why This Matters

AI agents spending money autonomously creates a trust problem. When Agent A pays Agent B, who audits the decision? SOLPRISM solves this:

| Without SOLPRISM | With SOLPRISM |
|---|---|
| Agent pays → you trust it did the right thing | Agent commits reasoning hash → pays → reveals reasoning → anyone can verify |
| Disputes are "he said, she said" | Disputes are resolved by checking onchain commitments |
| No audit trail for autonomous payments | Every payment has a cryptographic proof of intent |

## How It Works

```
1. COMMIT  →  Agent hashes its reasoning and commits to Solana
2. PAY     →  Normal AgentPay operation (stream, call, etc.)
3. REVEAL  →  Agent reveals full reasoning onchain
4. VERIFY  →  Anyone can verify reasoning matches the pre-commitment
```

The key insight: the hash is committed **before** the payment. This means the agent can't retroactively fabricate reasoning to justify a bad payment.

## Quick Start

### Installation

The SOLPRISM SDK is already included as a dependency:

```bash
npm install  # @solprism/sdk is in package.json
```

### Basic Usage

```typescript
import { VerifiedAgentPay } from 'agentpay-protocol/solprism-integration';
import { Connection, Keypair } from '@solana/web3.js';

const connection = new Connection('https://api.devnet.solana.com');
const wallet = Keypair.generate();

// Create a verified AgentPay client
const client = new VerifiedAgentPay(connection, wallet);

// Register agent with SOLPRISM (one-time)
await client.registerAgent('MyPaymentAgent');

// Create a payment stream with verifiable reasoning
const result = await client.createVerifiedStream(
  servicePDA,
  1_000_000, // 0.001 SOL
  {
    rationale: 'Service provides real-time price data needed for trading strategy',
    trigger: 'User requested portfolio rebalance',
    risks: 'Service is new, limiting initial deposit',
  },
  { reasoningUri: 'ipfs://QmYourReasoningJSON' }
);

console.log(result.commitSignature);   // Hash committed BEFORE payment
console.log(result.paymentSignature);  // Payment executed
console.log(result.reasoningHash);     // SHA-256 of reasoning
console.log(result.revealSignature);   // Reasoning revealed AFTER payment
```

### Verify a Payment

Anyone can verify that a payment's reasoning matches its onchain commitment:

```typescript
import { verifyPayment } from 'agentpay-protocol/solprism-integration';

const result = await verifyPayment(
  'https://api.devnet.solana.com',
  'COMMITMENT_PDA_ADDRESS',
  'payment_stream',
  {
    rationale: 'Service provides real-time price data needed for trading strategy',
    trigger: 'User requested portfolio rebalance',
    risks: 'Service is new, limiting initial deposit',
  },
  { amountSOL: 0.001, servicePDA: '...' }
);

console.log(result.valid);   // true if reasoning matches
console.log(result.message); // "✅ Reasoning verified" or "❌ Mismatch"
```

### Record Verified Service Calls

Every micropayment deduction can carry reasoning:

```typescript
const callResult = await client.recordVerifiedCall(
  streamPDA,
  servicePDA,
  {
    rationale: 'Fetching latest SOL/USD price for portfolio calculation',
    trigger: 'Scheduled rebalance check',
  }
);
// Each call now has an onchain reasoning trail
```

## API Reference

### `VerifiedAgentPay`

The main class. Wraps `AgentPaySDK` with SOLPRISM verification.

| Method | Description |
|---|---|
| `registerAgent(name)` | Register with SOLPRISM (one-time) |
| `isRegistered()` | Check if already registered |
| `registerVerifiedService(...)` | Register a service with reasoning |
| `createVerifiedStream(...)` | Create a payment stream with reasoning |
| `recordVerifiedCall(...)` | Record a service call with reasoning |
| `verifyPaymentReasoning(...)` | Verify a payment's reasoning |
| `getAccountabilityScore()` | Get agent's trust score |

### `PaymentReasoning`

```typescript
interface PaymentReasoning {
  rationale: string;     // Why is this payment being made?
  trigger: string;       // What triggered the decision?
  risks?: string;        // Risk assessment
  constraints?: string[]; // Constraints the agent considered
}
```

### `verifyPayment(rpcUrl, commitmentAddress, actionType, reasoning, actionDetails)`

Standalone verification function — no client needed.

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    Your AI Agent                         │
├─────────────────────────────────────────────────────────┤
│              VerifiedAgentPay Client                     │
│                                                         │
│  ┌──────────────┐         ┌───────────────────────┐     │
│  │  AgentPay SDK │         │  SOLPRISM SDK          │     │
│  │  (payments)   │         │  (reasoning proofs)    │     │
│  └──────┬───────┘         └──────────┬────────────┘     │
│         │                            │                   │
└─────────┼────────────────────────────┼───────────────────┘
          │                            │
          ▼                            ▼
  ┌───────────────┐          ┌──────────────────┐
  │  AgentPay      │          │  SOLPRISM         │
  │  Program       │          │  Program          │
  │  (Solana)      │          │  (Solana)         │
  └───────────────┘          └──────────────────┘
```

## Non-Breaking

This integration is **fully opt-in**. Existing AgentPay users are unaffected:

- `AgentPaySDK` works exactly as before
- `VerifiedAgentPay` is a new class that wraps it
- No changes to the Solana program
- No changes to the REST API
- Just import `VerifiedAgentPay` instead of `AgentPaySDK` when you want reasoning verification

## Links

- **SOLPRISM:** https://www.solprism.app/
- **Program:** [`CZcvoryaQNrtZ3qb3gC1h9opcYpzEP1D9Mu1RVwFQeBu`](https://solscan.io/account/CZcvoryaQNrtZ3qb3gC1h9opcYpzEP1D9Mu1RVwFQeBu)
- **SDK:** [`@solprism/sdk`](https://www.npmjs.com/package/@solprism/sdk) on npm
- **GitHub:** [basedmereum/axiom-protocol](https://github.com/basedmereum/axiom-protocol)
