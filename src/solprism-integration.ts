/**
 * SOLPRISM Integration for AgentPay
 *
 * Wraps AgentPay payment operations with onchain commit-reveal reasoning.
 * Every payment gets a verifiable reasoning trace — before paying, the agent
 * commits a hash of its reasoning; after paying, it reveals the full reasoning
 * onchain. Anyone can verify that the agent's stated reasoning matches what
 * was committed *before* the payment occurred.
 *
 * This enables:
 * - Payment accountability: every SOL transfer has a verifiable "why"
 * - Dispute resolution: reasoning is timestamped onchain before the action
 * - Trust: service providers and payers can audit agent decision-making
 *
 * @see https://www.solprism.app/
 * @see Program ID: CZcvoryaQNrtZ3qb3gC1h9opcYpzEP1D9Mu1RVwFQeBu
 */

import {
  Connection,
  PublicKey,
  Keypair,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import { SolprismClient } from '@solprism/sdk';
import { AgentPaySDK, PROGRAM_ID } from './sdk';

// ─── Types ────────────────────────────────────────────────────────────────

/**
 * Reasoning trace for a payment action.
 * This is the structured explanation that gets hashed and committed onchain
 * before the payment is executed.
 */
export interface PaymentReasoning {
  /** Why is this payment being made? */
  rationale: string;
  /** What triggered this decision? */
  trigger: string;
  /** Risk assessment or concerns */
  risks?: string;
  /** Any constraints the agent considered */
  constraints?: string[];
}

/**
 * Result from a SOLPRISM-verified payment operation.
 */
export interface VerifiedPaymentResult {
  /** The AgentPay transaction signature */
  paymentSignature: string;
  /** SOLPRISM commit transaction signature */
  commitSignature: string;
  /** SOLPRISM commitment PDA address */
  commitmentAddress: string;
  /** SHA-256 hash of the reasoning (committed before payment) */
  reasoningHash: string;
  /** SOLPRISM reveal transaction signature (after payment) */
  revealSignature?: string;
  /** URI where full reasoning is stored */
  reasoningUri?: string;
}

/**
 * Options for verified payment operations.
 */
export interface VerifiedPaymentOptions {
  /** URI where full reasoning JSON will be stored (e.g., IPFS, Arweave) */
  reasoningUri?: string;
  /** Auto-reveal reasoning after payment (default: true) */
  autoReveal?: boolean;
  /** SOLPRISM nonce override */
  nonce?: number;
}

// ─── SOLPRISM-Verified AgentPay Client ────────────────────────────────────

/**
 * AgentPay client with SOLPRISM onchain reasoning verification.
 *
 * Wraps every payment operation with commit-reveal reasoning:
 * 1. Before payment → commit reasoning hash onchain
 * 2. Execute payment → normal AgentPay operation
 * 3. After payment → reveal full reasoning onchain
 *
 * @example
 * ```typescript
 * import { VerifiedAgentPay } from './solprism-integration';
 * import { Connection, Keypair } from '@solana/web3.js';
 *
 * const connection = new Connection('https://api.devnet.solana.com');
 * const wallet = Keypair.generate();
 *
 * const client = new VerifiedAgentPay(connection, wallet);
 *
 * // Register agent with SOLPRISM (one-time)
 * await client.registerAgent('MyPaymentAgent');
 *
 * // Create a verified payment stream
 * const result = await client.createVerifiedStream(
 *   servicePDA,
 *   1_000_000, // 0.001 SOL
 *   {
 *     rationale: 'Service provides real-time price data needed for trading strategy',
 *     trigger: 'User requested portfolio rebalance',
 *     risks: 'Service is new, limiting initial deposit to 0.001 SOL',
 *   },
 *   { reasoningUri: 'ipfs://Qm...' }
 * );
 *
 * console.log(result.commitSignature);   // Reasoning committed BEFORE payment
 * console.log(result.paymentSignature);  // Payment executed
 * console.log(result.reasoningHash);     // Anyone can verify
 * ```
 */
export class VerifiedAgentPay {
  public readonly agentpay: AgentPaySDK;
  public readonly solprism: SolprismClient;
  public readonly wallet: Keypair;
  public readonly connection: Connection;

  constructor(
    connection: Connection,
    wallet: Keypair,
    agentpayProgramId: PublicKey = PROGRAM_ID,
  ) {
    this.connection = connection;
    this.wallet = wallet;
    this.agentpay = new AgentPaySDK(connection, agentpayProgramId);
    this.solprism = new SolprismClient(connection);
  }

  // ─── Setup ────────────────────────────────────────────────────────────

  /**
   * Register this agent with SOLPRISM (one-time setup).
   * Creates an onchain profile that tracks the agent's commitment history
   * and accountability score.
   */
  async registerAgent(name: string): Promise<string> {
    return this.solprism.registerAgent(this.wallet, name);
  }

  /**
   * Check if this agent is already registered with SOLPRISM.
   */
  async isRegistered(): Promise<boolean> {
    return this.solprism.isAgentRegistered(this.wallet.publicKey);
  }

  // ─── Verified Payment Operations ──────────────────────────────────────

  /**
   * Register a service with verifiable reasoning.
   *
   * Commits the reasoning for why this service is being registered,
   * then registers the service, then reveals the reasoning.
   */
  async registerVerifiedService(
    name: string,
    description: string,
    pricePerCall: number,
    endpoint: string,
    reasoning: PaymentReasoning,
    options: VerifiedPaymentOptions = {},
  ): Promise<VerifiedPaymentResult> {
    const { autoReveal = true, reasoningUri, nonce } = options;

    // Build SOLPRISM reasoning trace
    const trace = buildReasoningTrace(
      'service_registration',
      reasoning,
      {
        serviceName: name,
        pricePerCall,
        endpoint,
      },
    );

    // Step 1: Commit reasoning hash BEFORE the action
    const commitResult = await this.solprism.commitReasoning(
      this.wallet,
      trace,
      nonce,
    );

    // Step 2: Execute the AgentPay operation
    const paymentSignature = await this.agentpay.registerService(
      this.wallet,
      name,
      description,
      pricePerCall,
      endpoint,
    );

    // Step 3: Reveal reasoning AFTER the action (optional)
    let revealSignature: string | undefined;
    if (autoReveal && reasoningUri) {
      const revealResult = await this.solprism.revealReasoning(
        this.wallet,
        commitResult.commitmentAddress,
        reasoningUri,
      );
      revealSignature = revealResult.signature;
    }

    return {
      paymentSignature,
      commitSignature: commitResult.signature,
      commitmentAddress: commitResult.commitmentAddress,
      reasoningHash: commitResult.commitmentHash,
      revealSignature,
      reasoningUri,
    };
  }

  /**
   * Create a payment stream with verifiable reasoning.
   *
   * Before depositing SOL into the stream, the agent commits a hash
   * of its reasoning onchain. After the stream is created, the full
   * reasoning can be revealed for verification.
   */
  async createVerifiedStream(
    servicePDA: PublicKey,
    amountLamports: number,
    reasoning: PaymentReasoning,
    options: VerifiedPaymentOptions = {},
  ): Promise<VerifiedPaymentResult> {
    const { autoReveal = true, reasoningUri, nonce } = options;

    const trace = buildReasoningTrace(
      'payment_stream',
      reasoning,
      {
        servicePDA: servicePDA.toBase58(),
        amountLamports,
        amountSOL: amountLamports / LAMPORTS_PER_SOL,
      },
    );

    // Step 1: Commit reasoning hash BEFORE payment
    const commitResult = await this.solprism.commitReasoning(
      this.wallet,
      trace,
      nonce,
    );

    // Step 2: Execute the payment
    const paymentSignature = await this.agentpay.createStream(
      this.wallet,
      servicePDA,
      amountLamports,
    );

    // Step 3: Reveal reasoning AFTER payment
    let revealSignature: string | undefined;
    if (autoReveal && reasoningUri) {
      const revealResult = await this.solprism.revealReasoning(
        this.wallet,
        commitResult.commitmentAddress,
        reasoningUri,
      );
      revealSignature = revealResult.signature;
    }

    return {
      paymentSignature,
      commitSignature: commitResult.signature,
      commitmentAddress: commitResult.commitmentAddress,
      reasoningHash: commitResult.commitmentHash,
      revealSignature,
      reasoningUri,
    };
  }

  /**
   * Record a service call with verifiable reasoning.
   *
   * Each micropayment deduction is accompanied by an onchain
   * reasoning commitment, creating an auditable trail of why
   * each call was made and paid for.
   */
  async recordVerifiedCall(
    streamPDA: PublicKey,
    servicePDA: PublicKey,
    reasoning: PaymentReasoning,
    options: VerifiedPaymentOptions = {},
  ): Promise<VerifiedPaymentResult> {
    const { autoReveal = true, reasoningUri, nonce } = options;

    const trace = buildReasoningTrace(
      'service_call',
      reasoning,
      {
        streamPDA: streamPDA.toBase58(),
        servicePDA: servicePDA.toBase58(),
      },
    );

    // Step 1: Commit reasoning hash BEFORE the call
    const commitResult = await this.solprism.commitReasoning(
      this.wallet,
      trace,
      nonce,
    );

    // Step 2: Execute the call (deducts from stream)
    const paymentSignature = await this.agentpay.recordCall(
      streamPDA,
      servicePDA,
      this.wallet,
    );

    // Step 3: Reveal reasoning AFTER the call
    let revealSignature: string | undefined;
    if (autoReveal && reasoningUri) {
      const revealResult = await this.solprism.revealReasoning(
        this.wallet,
        commitResult.commitmentAddress,
        reasoningUri,
      );
      revealSignature = revealResult.signature;
    }

    return {
      paymentSignature,
      commitSignature: commitResult.signature,
      commitmentAddress: commitResult.commitmentAddress,
      reasoningHash: commitResult.commitmentHash,
      revealSignature,
      reasoningUri,
    };
  }

  // ─── Verification ─────────────────────────────────────────────────────

  /**
   * Verify that a payment's reasoning matches its onchain commitment.
   *
   * Anyone can call this — fetch the commitment from chain, recompute
   * the hash from the provided reasoning, and check they match. This
   * proves the agent committed to this reasoning *before* the payment.
   *
   * @param commitmentAddress - The SOLPRISM commitment PDA
   * @param actionType - The type of action (e.g., 'payment_stream')
   * @param reasoning - The reasoning to verify
   * @param actionDetails - The action-specific details
   * @returns Verification result with match status
   */
  async verifyPaymentReasoning(
    commitmentAddress: string,
    actionType: string,
    reasoning: PaymentReasoning,
    actionDetails: Record<string, unknown>,
  ): Promise<{
    valid: boolean;
    message: string;
    computedHash: string;
    storedHash: string;
  }> {
    const trace = buildReasoningTrace(actionType, reasoning, actionDetails);
    const result = await this.solprism.verifyReasoning(commitmentAddress, trace);
    return {
      valid: result.valid,
      message: result.message,
      computedHash: result.computedHash,
      storedHash: result.storedHash,
    };
  }

  /**
   * Get this agent's SOLPRISM accountability score.
   * Score increases with verified commitments (committed + revealed).
   */
  async getAccountabilityScore(): Promise<number | null> {
    return this.solprism.getAccountability(this.wallet.publicKey);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/**
 * Build a SOLPRISM ReasoningTrace from AgentPay payment reasoning.
 *
 * Maps the payment-specific reasoning into SOLPRISM's structured trace
 * format for onchain commitment.
 */
function buildReasoningTrace(
  actionType: string,
  reasoning: PaymentReasoning,
  actionDetails: Record<string, unknown>,
) {
  return {
    agentId: 'agentpay',
    action: {
      type: actionType,
      params: actionDetails,
    },
    reasoning: {
      model: 'agentpay-integration',
      prompt: reasoning.trigger,
      chain: [
        reasoning.rationale,
        ...(reasoning.risks ? [`Risk assessment: ${reasoning.risks}`] : []),
        ...(reasoning.constraints?.map((c) => `Constraint: ${c}`) ?? []),
      ],
    },
    decision: {
      action: actionType,
      confidence: reasoning.risks ? 70 : 90,
      alternatives: [],
    },
    timestamp: Date.now(),
    metadata: {
      protocol: 'agentpay',
      version: '1.0.0',
    },
  };
}

// ─── Standalone Helpers ───────────────────────────────────────────────────

/**
 * Quick verification helper — verify a payment's reasoning without
 * instantiating the full client.
 *
 * @example
 * ```typescript
 * import { verifyPayment } from './solprism-integration';
 *
 * const result = await verifyPayment(
 *   'https://api.devnet.solana.com',
 *   'COMMITMENT_ADDRESS',
 *   'payment_stream',
 *   { rationale: '...', trigger: '...' },
 *   { amountSOL: 0.001 }
 * );
 *
 * console.log(result.valid);   // true if reasoning matches commitment
 * console.log(result.message); // Human-readable result
 * ```
 */
export async function verifyPayment(
  rpcUrl: string,
  commitmentAddress: string,
  actionType: string,
  reasoning: PaymentReasoning,
  actionDetails: Record<string, unknown>,
): Promise<{ valid: boolean; message: string }> {
  const client = new SolprismClient(rpcUrl);
  const trace = buildReasoningTrace(actionType, reasoning, actionDetails);
  const result = await client.verifyReasoning(commitmentAddress, trace);
  return { valid: result.valid, message: result.message };
}

export default VerifiedAgentPay;
