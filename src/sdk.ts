import {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  TransactionInstruction,
  SystemProgram,
  LAMPORTS_PER_SOL,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import * as anchor from '@coral-xyz/anchor';
import { sha256 } from 'js-sha256';

// Program ID - will be updated after deployment
export const PROGRAM_ID = new PublicKey('CLj7W9Q2ey22nckFpDDJiWRm7f4DzaeThJVTsKM22J1A');

// PDA Seeds
const SERVICE_SEED = Buffer.from('service');
const STREAM_SEED = Buffer.from('stream');

export interface ServiceData {
  authority: PublicKey;
  name: string;
  description: string;
  pricePerCall: bigint;
  endpoint: string;
  totalCalls: bigint;
  totalEarned: bigint;
  isActive: boolean;
  createdAt: bigint;
  bump: number;
}

export interface StreamData {
  payer: PublicKey;
  service: PublicKey;
  deposited: bigint;
  spent: bigint;
  callsMade: bigint;
  createdAt: bigint;
  lastClaimAt: bigint;
  isActive: boolean;
  bump: number;
}

export class AgentPaySDK {
  private connection: Connection;
  private programId: PublicKey;

  constructor(connection: Connection, programId: PublicKey = PROGRAM_ID) {
    this.connection = connection;
    this.programId = programId;
  }

  // === PDA Derivation ===

  findServicePDA(authority: PublicKey, name: string): [PublicKey, number] {
    return PublicKey.findProgramAddressSync(
      [SERVICE_SEED, authority.toBuffer(), Buffer.from(name)],
      this.programId
    );
  }

  findStreamPDA(payer: PublicKey, service: PublicKey): [PublicKey, number] {
    return PublicKey.findProgramAddressSync(
      [STREAM_SEED, payer.toBuffer(), service.toBuffer()],
      this.programId
    );
  }

  // === Read Operations ===

  async getService(servicePDA: PublicKey): Promise<ServiceData | null> {
    try {
      const accountInfo = await this.connection.getAccountInfo(servicePDA);
      if (!accountInfo) return null;

      // Decode the account data (simplified - would need proper borsh deserialization)
      const data = accountInfo.data;
      // Skip discriminator (8 bytes)
      let offset = 8;

      const authority = new PublicKey(data.slice(offset, offset + 32));
      offset += 32;

      // Read name (4 bytes length + string)
      const nameLen = data.readUInt32LE(offset);
      offset += 4;
      const name = data.slice(offset, offset + nameLen).toString('utf-8');
      offset += nameLen;

      // Read description
      const descLen = data.readUInt32LE(offset);
      offset += 4;
      const description = data.slice(offset, offset + descLen).toString('utf-8');
      offset += descLen;

      // Read price per call (u64)
      const pricePerCall = data.readBigUInt64LE(offset);
      offset += 8;

      // Read endpoint
      const endpointLen = data.readUInt32LE(offset);
      offset += 4;
      const endpoint = data.slice(offset, offset + endpointLen).toString('utf-8');
      offset += endpointLen;

      // Read total calls
      const totalCalls = data.readBigUInt64LE(offset);
      offset += 8;

      // Read total earned
      const totalEarned = data.readBigUInt64LE(offset);
      offset += 8;

      // Read is_active
      const isActive = data[offset] === 1;
      offset += 1;

      // Read created_at
      const createdAt = data.readBigInt64LE(offset);
      offset += 8;

      // Read bump
      const bump = data[offset];

      return {
        authority,
        name,
        description,
        pricePerCall,
        endpoint,
        totalCalls,
        totalEarned,
        isActive,
        createdAt,
        bump,
      };
    } catch (error) {
      console.error('Error fetching service:', error);
      return null;
    }
  }

  async getStream(streamPDA: PublicKey): Promise<StreamData | null> {
    try {
      const accountInfo = await this.connection.getAccountInfo(streamPDA);
      if (!accountInfo) return null;

      const data = accountInfo.data;
      let offset = 8; // Skip discriminator

      const payer = new PublicKey(data.slice(offset, offset + 32));
      offset += 32;

      const service = new PublicKey(data.slice(offset, offset + 32));
      offset += 32;

      const deposited = data.readBigUInt64LE(offset);
      offset += 8;

      const spent = data.readBigUInt64LE(offset);
      offset += 8;

      const callsMade = data.readBigUInt64LE(offset);
      offset += 8;

      const createdAt = data.readBigInt64LE(offset);
      offset += 8;

      const lastClaimAt = data.readBigInt64LE(offset);
      offset += 8;

      const isActive = data[offset] === 1;
      offset += 1;

      const bump = data[offset];

      return {
        payer,
        service,
        deposited,
        spent,
        callsMade,
        createdAt,
        lastClaimAt,
        isActive,
        bump,
      };
    } catch (error) {
      console.error('Error fetching stream:', error);
      return null;
    }
  }

  // === Instruction Builders ===

  async buildRegisterServiceInstruction(
    authority: Keypair,
    name: string,
    description: string,
    pricePerCall: number,
    endpoint: string
  ): Promise<TransactionInstruction> {
    const [servicePDA] = this.findServicePDA(authority.publicKey, name);

    // Instruction discriminator for register_service
    const discriminator = Buffer.from(sha256.array('global:register_service').slice(0, 8));

    // Encode instruction data
    const nameBytes = Buffer.from(name, 'utf-8');
    const descBytes = Buffer.from(description, 'utf-8');
    const endpointBytes = Buffer.from(endpoint, 'utf-8');

    const dataLen =
      8 + // discriminator
      4 + nameBytes.length +
      4 + descBytes.length +
      8 + // price_per_call
      4 + endpointBytes.length;

    const data = Buffer.alloc(dataLen);
    let offset = 0;

    discriminator.copy(data, offset);
    offset += 8;

    data.writeUInt32LE(nameBytes.length, offset);
    offset += 4;
    nameBytes.copy(data, offset);
    offset += nameBytes.length;

    data.writeUInt32LE(descBytes.length, offset);
    offset += 4;
    descBytes.copy(data, offset);
    offset += descBytes.length;

    data.writeBigUInt64LE(BigInt(pricePerCall), offset);
    offset += 8;

    data.writeUInt32LE(endpointBytes.length, offset);
    offset += 4;
    endpointBytes.copy(data, offset);

    return new TransactionInstruction({
      keys: [
        { pubkey: servicePDA, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      programId: this.programId,
      data,
    });
  }

  async buildCreateStreamInstruction(
    payer: Keypair,
    servicePDA: PublicKey,
    amount: number
  ): Promise<TransactionInstruction> {
    const [streamPDA] = this.findStreamPDA(payer.publicKey, servicePDA);

    const discriminator = Buffer.from(sha256.array('global:create_stream').slice(0, 8));

    const data = Buffer.alloc(16);
    discriminator.copy(data, 0);
    data.writeBigUInt64LE(BigInt(amount), 8);

    return new TransactionInstruction({
      keys: [
        { pubkey: streamPDA, isSigner: false, isWritable: true },
        { pubkey: servicePDA, isSigner: false, isWritable: false },
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      programId: this.programId,
      data,
    });
  }

  async buildRecordCallInstruction(
    streamPDA: PublicKey,
    servicePDA: PublicKey,
    serviceAuthority: Keypair
  ): Promise<TransactionInstruction> {
    const discriminator = Buffer.from(sha256.array('global:record_call').slice(0, 8));

    return new TransactionInstruction({
      keys: [
        { pubkey: streamPDA, isSigner: false, isWritable: true },
        { pubkey: servicePDA, isSigner: false, isWritable: true },
        { pubkey: serviceAuthority.publicKey, isSigner: true, isWritable: false },
      ],
      programId: this.programId,
      data: discriminator,
    });
  }

  // === High-Level Operations ===

  async registerService(
    authority: Keypair,
    name: string,
    description: string,
    pricePerCall: number,
    endpoint: string
  ): Promise<string> {
    const ix = await this.buildRegisterServiceInstruction(
      authority,
      name,
      description,
      pricePerCall,
      endpoint
    );

    const tx = new Transaction().add(ix);
    const signature = await sendAndConfirmTransaction(this.connection, tx, [authority]);
    return signature;
  }

  async createStream(
    payer: Keypair,
    servicePDA: PublicKey,
    amountLamports: number
  ): Promise<string> {
    const ix = await this.buildCreateStreamInstruction(payer, servicePDA, amountLamports);

    const tx = new Transaction().add(ix);
    const signature = await sendAndConfirmTransaction(this.connection, tx, [payer]);
    return signature;
  }

  async recordCall(
    streamPDA: PublicKey,
    servicePDA: PublicKey,
    serviceAuthority: Keypair
  ): Promise<string> {
    const ix = await this.buildRecordCallInstruction(streamPDA, servicePDA, serviceAuthority);

    const tx = new Transaction().add(ix);
    const signature = await sendAndConfirmTransaction(this.connection, tx, [serviceAuthority]);
    return signature;
  }

  // === Utility ===

  lamportsToSol(lamports: bigint | number): number {
    return Number(lamports) / LAMPORTS_PER_SOL;
  }

  solToLamports(sol: number): number {
    return Math.floor(sol * LAMPORTS_PER_SOL);
  }
}

export default AgentPaySDK;
