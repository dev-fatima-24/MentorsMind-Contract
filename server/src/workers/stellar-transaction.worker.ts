import { Worker, Job, UnrecoverableError } from 'bullmq';
import { Server, TransactionBuilder, Networks, Keypair, Operation } from '@stellar/stellar-sdk';
import { Pool } from 'pg';

const HORIZON_URL = process.env.STELLAR_HORIZON_URL || 'https://horizon-testnet.stellar.org';
const horizonServer = new Server(HORIZON_URL);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export interface StellarTransactionJob {
  transactionId: string;
  transactionXdr: string;
  userId: string;
  retryCount?: number;
}

/**
 * Stellar Transaction Worker
 * 
 * Processes Stellar transactions from a BullMQ queue.
 * 
 * ISSUE #198 FIX:
 * Previous implementation set (err as any).retryable = false on errors,
 * but BullMQ doesn't natively read a 'retryable' property. This caused
 * definitively rejected transactions (bad sequence, insufficient balance)
 * to be retried up to maxAttempts (40 times), submitting the same invalid
 * XDR repeatedly.
 * 
 * SOLUTION:
 * Use BullMQ's UnrecoverableError class to signal permanent failures.
 * UnrecoverableError moves the job directly to the failed state without
 * retrying, preventing unnecessary resubmissions of invalid transactions.
 */

/**
 * Process a Stellar transaction job
 */
async function processStellarTransaction(job: Job<StellarTransactionJob>): Promise<any> {
  const { transactionId, transactionXdr, userId } = job.data;

  console.log(`Processing Stellar transaction ${transactionId} for user ${userId}`);

  try {
    // Submit transaction to Stellar network
    const transaction = TransactionBuilder.fromXDR(transactionXdr, Networks.TESTNET);
    const result = await horizonServer.submitTransaction(transaction as any);

    if (!result.successful) {
      // Transaction was rejected by Stellar
      const resultXdr = result.result_xdr;
      
      // Parse the error to determine if it's recoverable
      const errorType = parseTransactionError(resultXdr);
      
      if (isUnrecoverableError(errorType)) {
        // Permanent failure - don't retry
        await updateTransactionStatus(transactionId, 'failed', errorType);
        
        // Use UnrecoverableError to prevent retries
        throw new UnrecoverableError(
          `Stellar transaction rejected: ${errorType}. Result XDR: ${resultXdr}`
        );
      } else {
        // Potentially recoverable error (e.g., network congestion)
        await updateTransactionStatus(transactionId, 'pending', errorType);
        throw new Error(`Stellar transaction failed (recoverable): ${errorType}`);
      }
    }

    // Transaction succeeded
    await updateTransactionStatus(transactionId, 'confirmed', null, result.hash);
    
    console.log(`Transaction ${transactionId} confirmed: ${result.hash}`);
    
    return {
      transactionId,
      hash: result.hash,
      ledger: result.ledger,
      successful: true,
    };

  } catch (error) {
    // If it's already an UnrecoverableError, re-throw it
    if (error instanceof UnrecoverableError) {
      throw error;
    }

    // Handle other errors
    if (error instanceof Error) {
      const errorMessage = error.message.toLowerCase();
      
      // Check for unrecoverable error patterns
      if (
        errorMessage.includes('bad sequence') ||
        errorMessage.includes('insufficient balance') ||
        errorMessage.includes('tx_bad_seq') ||
        errorMessage.includes('tx_insufficient_balance') ||
        errorMessage.includes('tx_bad_auth') ||
        errorMessage.includes('invalid signature') ||
        errorMessage.includes('malformed transaction')
      ) {
        await updateTransactionStatus(transactionId, 'failed', error.message);
        throw new UnrecoverableError(
          `Unrecoverable Stellar error: ${error.message}`
        );
      }
    }

    // For other errors, allow retry
    console.error(`Transaction ${transactionId} error (will retry):`, error);
    throw error;
  }
}

/**
 * Parse Stellar transaction error from result XDR
 */
function parseTransactionError(resultXdr: string): string {
  try {
    // This is a simplified parser - in production, use stellar-sdk's XDR parser
    if (resultXdr.includes('tx_bad_seq')) return 'tx_bad_seq';
    if (resultXdr.includes('tx_insufficient_balance')) return 'tx_insufficient_balance';
    if (resultXdr.includes('tx_bad_auth')) return 'tx_bad_auth';
    if (resultXdr.includes('tx_failed')) return 'tx_failed';
    if (resultXdr.includes('tx_too_early')) return 'tx_too_early';
    if (resultXdr.includes('tx_too_late')) return 'tx_too_late';
    if (resultXdr.includes('tx_missing_operation')) return 'tx_missing_operation';
    if (resultXdr.includes('tx_bad_auth_extra')) return 'tx_bad_auth_extra';
    if (resultXdr.includes('tx_insufficient_fee')) return 'tx_insufficient_fee';
    
    return 'unknown_error';
  } catch (error) {
    return 'parse_error';
  }
}

/**
 * Determine if an error is unrecoverable (should not retry)
 */
function isUnrecoverableError(errorType: string): boolean {
  const unrecoverableErrors = [
    'tx_bad_seq',           // Bad sequence number - transaction is stale
    'tx_insufficient_balance', // Insufficient balance - won't change on retry
    'tx_bad_auth',          // Bad authentication - signature issue
    'tx_bad_auth_extra',    // Extra unauthorized signatures
    'tx_missing_operation', // Malformed transaction
    'tx_too_late',          // Transaction expired
  ];

  return unrecoverableErrors.includes(errorType);
}

/**
 * Update transaction status in database
 */
async function updateTransactionStatus(
  transactionId: string,
  status: 'pending' | 'confirmed' | 'failed',
  errorMessage: string | null,
  stellarTxHash?: string
): Promise<void> {
  await pool.query(
    `UPDATE stellar_transactions
     SET status = $1,
         error_message = $2,
         stellar_tx_hash = $3,
         updated_at = NOW()
     WHERE transaction_id = $1`,
    [status, errorMessage, stellarTxHash || null, transactionId]
  );
}

/**
 * Create and start the Stellar transaction worker
 */
export function createStellarTransactionWorker(): Worker<StellarTransactionJob> {
  const worker = new Worker<StellarTransactionJob>(
    'stellar-transactions',
    processStellarTransaction,
    {
      connection: {
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379'),
      },
      concurrency: 5,
      limiter: {
        max: 10,
        duration: 1000, // 10 transactions per second
      },
      settings: {
        maxStalledCount: 3,
        stalledInterval: 30000,
      },
    }
  );

  worker.on('completed', (job) => {
    console.log(`Job ${job.id} completed successfully`);
  });

  worker.on('failed', (job, err) => {
    if (err instanceof UnrecoverableError) {
      console.error(`Job ${job?.id} failed permanently (no retry):`, err.message);
    } else {
      console.error(`Job ${job?.id} failed (will retry):`, err.message);
    }
  });

  worker.on('error', (err) => {
    console.error('Worker error:', err);
  });

  return worker;
}

/**
 * Gracefully shutdown the worker
 */
export async function shutdownWorker(worker: Worker): Promise<void> {
  console.log('Shutting down Stellar transaction worker...');
  await worker.close();
  await pool.end();
  console.log('Worker shutdown complete');
}
