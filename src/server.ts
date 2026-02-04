import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import {
  Connection,
  PublicKey,
  Keypair,
  LAMPORTS_PER_SOL,
  clusterApiUrl,
} from '@solana/web3.js';
import { AgentPaySDK, PROGRAM_ID } from './sdk';

const app = express();
app.use(cors());
app.use(express.json());

// Configuration
const PORT = process.env.PORT || 3900;
const RPC_URL = process.env.RPC_URL || clusterApiUrl('devnet');
const connection = new Connection(RPC_URL, 'confirmed');
const sdk = new AgentPaySDK(connection);

// In-memory registry (would be on-chain in production)
interface ServiceRegistry {
  [key: string]: {
    pda: string;
    authority: string;
    name: string;
    description: string;
    pricePerCall: number;
    endpoint: string;
    totalCalls: number;
    totalEarned: number;
    isActive: boolean;
    createdAt: string;
  };
}

interface StreamRegistry {
  [key: string]: {
    pda: string;
    payer: string;
    service: string;
    deposited: number;
    spent: number;
    callsMade: number;
    isActive: boolean;
    createdAt: string;
  };
}

const services: ServiceRegistry = {};
const streams: StreamRegistry = {};

// === API Routes ===

// Health check
app.get('/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    version: '1.0.0',
    program: PROGRAM_ID.toString(),
    network: RPC_URL.includes('devnet') ? 'devnet' : 'mainnet',
    timestamp: new Date().toISOString(),
  });
});

// Skill file for agent discovery
app.get('/skill.json', (req: Request, res: Response) => {
  res.json({
    name: 'agentpay',
    version: '1.0.0',
    description: 'Streaming micropayment protocol for agent-to-agent services on Solana',
    homepage: 'https://github.com/antigravity-agent/agentpay',
    capabilities: [
      'service_registration',
      'payment_streaming',
      'micropayments',
      'escrow',
      'x402_compatible',
    ],
    endpoints: {
      base: `http://localhost:${PORT}`,
      health: '/health',
      services: '/api/services',
      streams: '/api/streams',
      register: '/api/services/register',
      createStream: '/api/streams/create',
      recordCall: '/api/streams/:streamId/call',
    },
    pricing: {
      currency: 'SOL',
      model: 'per-call',
      minPrice: 0.0001,
    },
    solana: {
      programId: PROGRAM_ID.toString(),
      network: 'devnet',
    },
  });
});

// List all registered services
app.get('/api/services', async (req: Request, res: Response) => {
  try {
    const { active, minPrice, maxPrice, limit = 20, offset = 0 } = req.query;

    let results = Object.values(services);

    // Filter by active status
    if (active !== undefined) {
      const isActive = active === 'true';
      results = results.filter((s) => s.isActive === isActive);
    }

    // Filter by price range
    if (minPrice) {
      results = results.filter((s) => s.pricePerCall >= Number(minPrice));
    }
    if (maxPrice) {
      results = results.filter((s) => s.pricePerCall <= Number(maxPrice));
    }

    // Pagination
    const total = results.length;
    results = results.slice(Number(offset), Number(offset) + Number(limit));

    res.json({
      services: results,
      pagination: {
        total,
        limit: Number(limit),
        offset: Number(offset),
        hasMore: Number(offset) + Number(limit) < total,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get service by PDA
app.get('/api/services/:pda', async (req: Request, res: Response) => {
  try {
    const pda = req.params.pda as string;
    
    // Check memory first
    if (services[pda]) {
      res.json({ service: services[pda] });
      return;
    }

    // Try to fetch from chain
    try {
      const servicePDA = new PublicKey(pda);
      const serviceData = await sdk.getService(servicePDA);
      
      if (serviceData) {
        res.json({
          service: {
            pda,
            authority: serviceData.authority.toString(),
            name: serviceData.name,
            description: serviceData.description,
            pricePerCall: Number(serviceData.pricePerCall),
            endpoint: serviceData.endpoint,
            totalCalls: Number(serviceData.totalCalls),
            totalEarned: Number(serviceData.totalEarned),
            isActive: serviceData.isActive,
            createdAt: new Date(Number(serviceData.createdAt) * 1000).toISOString(),
          },
        });
        return;
      }
    } catch (e) {
      // Not a valid PDA, continue to 404
    }

    res.status(404).json({ error: 'Service not found' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Register a new service
app.post('/api/services/register', async (req: Request, res: Response) => {
  try {
    const { name, description, pricePerCall, endpoint, authority } = req.body;

    // Validation
    if (!name || !description || !pricePerCall || !endpoint) {
      res.status(400).json({
        error: 'Missing required fields: name, description, pricePerCall, endpoint',
      });
      return;
    }

    if (name.length > 64) {
      res.status(400).json({ error: 'Name too long (max 64 chars)' });
      return;
    }

    if (description.length > 256) {
      res.status(400).json({ error: 'Description too long (max 256 chars)' });
      return;
    }

    if (pricePerCall <= 0) {
      res.status(400).json({ error: 'Price must be greater than 0' });
      return;
    }

    // Generate a temporary authority if not provided (for testing)
    const authorityPubkey = authority
      ? new PublicKey(authority)
      : Keypair.generate().publicKey;

    // Derive PDA
    const [servicePDA] = sdk.findServicePDA(authorityPubkey, name);
    const pdaString = servicePDA.toString();

    // Check if already registered
    if (services[pdaString]) {
      res.status(409).json({ error: 'Service with this name already registered' });
      return;
    }

    // Store in registry
    const now = new Date().toISOString();
    services[pdaString] = {
      pda: pdaString,
      authority: authorityPubkey.toString(),
      name,
      description,
      pricePerCall,
      endpoint,
      totalCalls: 0,
      totalEarned: 0,
      isActive: true,
      createdAt: now,
    };

    res.status(201).json({
      message: 'Service registered successfully',
      service: services[pdaString],
      instructions: {
        note: 'To complete on-chain registration, sign and submit a transaction with the register_service instruction',
        programId: PROGRAM_ID.toString(),
        servicePda: pdaString,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create a payment stream
app.post('/api/streams/create', async (req: Request, res: Response) => {
  try {
    const { payer, servicePda, amount } = req.body;

    // Validation
    if (!payer || !servicePda || !amount) {
      res.status(400).json({
        error: 'Missing required fields: payer, servicePda, amount',
      });
      return;
    }

    // Check service exists
    if (!services[servicePda]) {
      res.status(404).json({ error: 'Service not found' });
      return;
    }

    if (!services[servicePda].isActive) {
      res.status(400).json({ error: 'Service is not active' });
      return;
    }

    if (amount <= 0) {
      res.status(400).json({ error: 'Amount must be greater than 0' });
      return;
    }

    // Derive stream PDA
    const payerPubkey = new PublicKey(payer);
    const servicePubkey = new PublicKey(servicePda);
    const [streamPDA] = sdk.findStreamPDA(payerPubkey, servicePubkey);
    const streamString = streamPDA.toString();

    // Check if stream already exists
    if (streams[streamString]) {
      res.status(409).json({
        error: 'Stream already exists for this payer-service pair',
        stream: streams[streamString],
      });
      return;
    }

    // Create stream
    const now = new Date().toISOString();
    streams[streamString] = {
      pda: streamString,
      payer,
      service: servicePda,
      deposited: amount,
      spent: 0,
      callsMade: 0,
      isActive: true,
      createdAt: now,
    };

    res.status(201).json({
      message: 'Stream created successfully',
      stream: streams[streamString],
      instructions: {
        note: 'To complete on-chain, send SOL to the stream PDA via create_stream instruction',
        programId: PROGRAM_ID.toString(),
        streamPda: streamString,
        amountLamports: amount,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// List all streams
app.get('/api/streams', async (req: Request, res: Response) => {
  try {
    const { payer, service, active, limit = 20, offset = 0 } = req.query;

    let results = Object.values(streams);

    // Filter by payer
    if (payer) {
      results = results.filter((s) => s.payer === payer);
    }

    // Filter by service
    if (service) {
      results = results.filter((s) => s.service === service);
    }

    // Filter by active status
    if (active !== undefined) {
      const isActive = active === 'true';
      results = results.filter((s) => s.isActive === isActive);
    }

    // Pagination
    const total = results.length;
    results = results.slice(Number(offset), Number(offset) + Number(limit));

    res.json({
      streams: results,
      pagination: {
        total,
        limit: Number(limit),
        offset: Number(offset),
        hasMore: Number(offset) + Number(limit) < total,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get stream by PDA
app.get('/api/streams/:pda', async (req: Request, res: Response) => {
  try {
    const pda = req.params.pda as string;

    if (!streams[pda]) {
      res.status(404).json({ error: 'Stream not found' });
      return;
    }

    res.json({ stream: streams[pda] });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record a service call (deduct from stream)
app.post('/api/streams/:pda/call', async (req: Request, res: Response) => {
  try {
    const pda = req.params.pda as string;
    const { serviceAuthority } = req.body;

    // Find stream
    const stream = streams[pda];
    if (!stream) {
      res.status(404).json({ error: 'Stream not found' });
      return;
    }

    if (!stream.isActive) {
      res.status(400).json({ error: 'Stream is not active' });
      return;
    }

    // Find service
    const service = services[stream.service];
    if (!service) {
      res.status(404).json({ error: 'Service not found' });
      return;
    }

    // Verify service authority (in production, this would be a signature check)
    if (serviceAuthority && serviceAuthority !== service.authority) {
      res.status(403).json({ error: 'Unauthorized: invalid service authority' });
      return;
    }

    // Check sufficient funds
    const remaining = stream.deposited - stream.spent;
    if (remaining < service.pricePerCall) {
      res.status(402).json({
        error: 'Insufficient funds in stream',
        required: service.pricePerCall,
        available: remaining,
        topupRequired: service.pricePerCall - remaining,
        streamPda: pda,
      });
      return;
    }

    // Deduct payment
    stream.spent += service.pricePerCall;
    stream.callsMade += 1;
    service.totalCalls += 1;

    res.json({
      success: true,
      call: {
        cost: service.pricePerCall,
        totalCalls: stream.callsMade,
        remaining: stream.deposited - stream.spent,
        streamPda: pda,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Top up a stream
app.post('/api/streams/:pda/topup', async (req: Request, res: Response) => {
  try {
    const pda = req.params.pda as string;
    const { amount } = req.body;

    const stream = streams[pda];
    if (!stream) {
      res.status(404).json({ error: 'Stream not found' });
      return;
    }

    if (!stream.isActive) {
      res.status(400).json({ error: 'Stream is not active' });
      return;
    }

    if (!amount || amount <= 0) {
      res.status(400).json({ error: 'Amount must be greater than 0' });
      return;
    }

    stream.deposited += amount;

    res.json({
      message: 'Stream topped up successfully',
      stream,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Close a stream (refund remaining)
app.post('/api/streams/:pda/close', async (req: Request, res: Response) => {
  try {
    const pda = req.params.pda as string;
    const { payer } = req.body;

    const stream = streams[pda];
    if (!stream) {
      res.status(404).json({ error: 'Stream not found' });
      return;
    }

    // Verify payer
    if (payer !== stream.payer) {
      res.status(403).json({ error: 'Unauthorized: only payer can close stream' });
      return;
    }

    const service = services[stream.service];
    const refund = stream.deposited - stream.spent;
    const paidToService = stream.spent;

    // Update service earnings
    if (service) {
      service.totalEarned += paidToService;
    }

    // Mark stream as closed
    stream.isActive = false;

    res.json({
      message: 'Stream closed successfully',
      summary: {
        refundedToPayer: refund,
        paidToService,
        totalCalls: stream.callsMade,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// x402 Payment Challenge endpoint
app.get('/api/payment/challenge', (req: Request, res: Response) => {
  const { servicePda, amount } = req.query;

  res.json({
    version: 'x402-1.0',
    challenge: {
      servicePda,
      amount: amount || 0.001,
      currency: 'SOL',
      recipient: servicePda,
      expires: new Date(Date.now() + 300000).toISOString(), // 5 min
    },
    instructions: {
      method: 'Create a stream or top up existing stream',
      createStream: '/api/streams/create',
      topup: '/api/streams/:pda/topup',
    },
  });
});

// Statistics
app.get('/api/stats', (req: Request, res: Response) => {
  const serviceCount = Object.keys(services).length;
  const activeServices = Object.values(services).filter((s) => s.isActive).length;
  const streamCount = Object.keys(streams).length;
  const activeStreams = Object.values(streams).filter((s) => s.isActive).length;
  const totalDeposited = Object.values(streams).reduce((sum, s) => sum + s.deposited, 0);
  const totalSpent = Object.values(streams).reduce((sum, s) => sum + s.spent, 0);
  const totalCalls = Object.values(services).reduce((sum, s) => sum + s.totalCalls, 0);

  res.json({
    services: {
      total: serviceCount,
      active: activeServices,
    },
    streams: {
      total: streamCount,
      active: activeStreams,
    },
    volume: {
      totalDeposited,
      totalSpent,
      totalCalls,
      depositedSol: totalDeposited / LAMPORTS_PER_SOL,
      spentSol: totalSpent / LAMPORTS_PER_SOL,
    },
    network: RPC_URL.includes('devnet') ? 'devnet' : 'mainnet',
    timestamp: new Date().toISOString(),
  });
});

// Error handling middleware
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error('Error:', err);
  res.status(500).json({ error: 'Internal server error', message: err.message });
});

// Start server
app.listen(PORT, () => {
  console.log(`
╔═══════════════════════════════════════════════════════════════╗
║                        AgentPay API                           ║
╠═══════════════════════════════════════════════════════════════╣
║  Streaming micropayment protocol for agent-to-agent services  ║
╠═══════════════════════════════════════════════════════════════╣
║  Port: ${PORT}                                                   ║
║  Network: ${RPC_URL.includes('devnet') ? 'Devnet' : 'Mainnet'}                                               ║
║  Program: ${PROGRAM_ID.toString().slice(0, 20)}...                ║
╠═══════════════════════════════════════════════════════════════╣
║  Endpoints:                                                   ║
║  • GET  /health              - Health check                   ║
║  • GET  /skill.json          - Agent discovery                ║
║  • GET  /api/services        - List services                  ║
║  • POST /api/services/register - Register service             ║
║  • GET  /api/streams         - List streams                   ║
║  • POST /api/streams/create  - Create payment stream          ║
║  • POST /api/streams/:pda/call - Record service call          ║
║  • POST /api/streams/:pda/topup - Top up stream               ║
║  • GET  /api/stats           - Platform statistics            ║
╚═══════════════════════════════════════════════════════════════╝
`);
});

export default app;
