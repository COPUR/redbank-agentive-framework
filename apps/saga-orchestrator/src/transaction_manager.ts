import { logger } from '@redbank/shared-core';

type TransactionState = 'PENDING' | 'COMMITTED' | 'ROLLED_BACK';

interface TransactionRecord {
    txId: string;
    accountId: string;
    amount: number;
    state: TransactionState;
    timestamp: number;
}

export class TransactionManager {
    // In-memory mock for PostgreSQL state-locking table
    private locks: Map<string, TransactionRecord> = new Map();

    public lockTransaction(txId: string, accountId: string, amount: number): boolean {
        if (this.locks.has(txId)) {
            logger.warn(`Transaction ${txId} is already locked. Concurrent execution prevented.`);
            return false;
        }

        this.locks.set(txId, {
            txId,
            accountId,
            amount,
            state: 'PENDING',
            timestamp: Date.now()
        });
        
        logger.info(`Acquired PENDING state-lock for Transaction ${txId} on Account ${accountId}.`);
        return true;
    }

    public commitTransaction(txId: string): void {
        const record = this.locks.get(txId);
        if (!record || record.state !== 'PENDING') {
            logger.error(`Cannot commit. Transaction ${txId} is not in PENDING state.`);
            return;
        }

        record.state = 'COMMITTED';
        this.locks.set(txId, record);
        logger.info(`Transaction ${txId} successfully COMMITTED.`);
    }

    public processRollback(txId: string): void {
        const record = this.locks.get(txId);
        
        if (!record) {
            // Out of order event: Rollback arrived before the start event!
            logger.warn(`Out-of-order Rollback detected for ${txId}! Locking state as ROLLED_BACK to prevent future execution.`);
            this.locks.set(txId, {
                txId,
                accountId: 'UNKNOWN',
                amount: 0,
                state: 'ROLLED_BACK',
                timestamp: Date.now()
            });
            return;
        }

        if (record.state === 'COMMITTED') {
            logger.error(`SAGA Failure: Cannot rollback ${txId}. Already COMMITTED.`);
            return;
        }

        record.state = 'ROLLED_BACK';
        this.locks.set(txId, record);
        logger.info(`Transaction ${txId} safely ROLLED_BACK. Concurrency integrity maintained.`);
    }
}
