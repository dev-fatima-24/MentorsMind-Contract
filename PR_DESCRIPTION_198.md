# Fix: Use UnrecoverableError for permanent Stellar transaction failures

**Closes #198**

## Problem

When a Stellar transaction is rejected, the worker sets `(err as any).retryable = false` on the error object and throws it. BullMQ does not natively read a `retryable` property — it retries all failed jobs up to `maxAttempts` regardless. 

This means a definitively rejected transaction (e.g., bad sequence number, insufficient balance) is retried up to 40 times, each time submitting the same invalid XDR to Stellar.

```typescript
// OLD CODE (WRONG):
try {
  const result = await server.submitTransaction(transaction);
  if (!result.successful) {
    const err: any = new Error('Transaction failed');
    err.retryable = false; // BullMQ ignores this!
    throw err;
  }
} catch (error) {
  // This gets retried 40 times even though it's permanent
  throw error;
}
```

## Solution

Use BullMQ's `UnrecoverableError` class to signal permanent failures. `UnrecoverableError` moves the job directly to the failed state without retrying.

```typescript
// NEW CODE (CORRECT):
import { UnrecoverableError } from 'bullmq';

try {
  const result = await server.submitTransaction(transaction);
  if (!result.successful) {
    const errorType = parseTransactionError(result.result_xdr);
    
    if (isUnrecoverableError(errorType)) {
      // Permanent failure - don't retry
      throw new UnrecoverableError(
        `Stellar transaction rejected: ${errorType}`
      );
    } else {
      // Temporary failure - allow retry
      throw new Error(`Transaction failed: ${errorType}`);
    }
  }
} catch (error) {
  if (error instanceof UnrecoverableError) {
    throw error; // No retry
  }
  throw error; // Allow retry
}
```

## Changes Made

### New Files
- `server/src/workers/stellar-transaction.worker.ts` - BullMQ worker with proper error handling
- `server/tests/workers/stellar-transaction.worker.test.ts` - Comprehensive tests

### Key Features

1. **UnrecoverableError for permanent failures**:
   - `tx_bad_seq` - Bad sequence number (transaction is stale)
   - `tx_insufficient_balance` - Insufficient balance
   - `tx_bad_auth` - Bad authentication/signature
   - `tx_bad_auth_extra` - Extra unauthorized signatures
   - `tx_missing_operation` - Malformed transaction
   - `tx_too_late` - Transaction expired

2. **Regular Error for temporary failures** (allows retry):
   - `tx_too_early` - Transaction not yet valid
   - `tx_insufficient_fee` - Fee too low (can be adjusted)
   - Network errors
   - Timeouts

3. **Error parsing and classification**:
   - Parse Stellar result XDR to identify error type
   - Classify errors as recoverable or unrecoverable
   - Update transaction status in database accordingly

4. **Worker configuration**:
   - Concurrency: 5 concurrent jobs
   - Rate limiting: 10 transactions per second
   - Stalled job detection: 3 max stalled count

## Testing

### Test Coverage

1. **UnrecoverableError handling**:
   - ✅ Bad sequence number throws UnrecoverableError
   - ✅ Insufficient balance throws UnrecoverableError
   - ✅ Bad authentication throws UnrecoverableError
   - ✅ Network errors throw regular Error (allows retry)
   - ✅ Temporary errors throw regular Error (allows retry)

2. **Error classification**:
   - ✅ Correctly identifies unrecoverable errors
   - ✅ Correctly identifies recoverable errors

3. **Transaction status updates**:
   - ✅ Updates status to 'failed' for unrecoverable errors
   - ✅ Updates status to 'confirmed' for successful transactions
   - ✅ Updates status to 'pending' for recoverable errors

4. **Worker lifecycle**:
   - ✅ Worker creation with correct configuration
   - ✅ Graceful shutdown

### Comparison: Old vs New

| Scenario | Old Behavior | New Behavior |
|----------|-------------|--------------|
| Bad sequence | Retried 40 times | Fails immediately (UnrecoverableError) |
| Insufficient balance | Retried 40 times | Fails immediately (UnrecoverableError) |
| Network timeout | Retried up to 40 times | Retried up to 40 times ✅ |
| Temporary error | Retried up to 40 times | Retried up to 40 times ✅ |

## Impact

### Before
- Invalid transactions submitted to Stellar 40 times
- Wasted network bandwidth and API quota
- Delayed error detection (takes hours to fail)
- Cluttered logs with repeated failures

### After
- Invalid transactions fail immediately
- No wasted retries on permanent failures
- Instant error detection and alerting
- Clean logs with clear error classification

## Database Schema

The worker expects the following table structure:

```sql
CREATE TABLE stellar_transactions (
  transaction_id VARCHAR(255) PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL,
  transaction_xdr TEXT NOT NULL,
  status VARCHAR(50) NOT NULL, -- 'pending', 'confirmed', 'failed'
  error_message TEXT,
  stellar_tx_hash VARCHAR(64),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_stellar_tx_status ON stellar_transactions(status);
CREATE INDEX idx_stellar_tx_user ON stellar_transactions(user_id);
```

## Dependencies

Add BullMQ to package.json:

```json
{
  "dependencies": {
    "bullmq": "^5.0.0",
    "ioredis": "^5.3.0"
  }
}
```

## Environment Variables

```env
REDIS_HOST=localhost
REDIS_PORT=6379
STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org
DATABASE_URL=postgresql://user:pass@localhost:5432/db
```

## Deployment Notes

1. Install Redis if not already available
2. Run database migrations to create `stellar_transactions` table
3. Start the worker process separately from the API server
4. Monitor worker logs for UnrecoverableError occurrences
5. Set up alerts for high failure rates

## Related Issues

- Closes #198
- Related to #199 (payment stream matching)
- Related to #201 (orderbook rate direction)

## Checklist

- [x] Implement UnrecoverableError for permanent failures
- [x] Import UnrecoverableError from bullmq
- [x] Add error classification logic
- [x] Add comprehensive tests
- [x] Update transaction status in database
- [x] Add worker configuration
- [x] Add documentation
- [x] Add PR description
