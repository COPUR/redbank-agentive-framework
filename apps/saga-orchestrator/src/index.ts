import { logger } from '@redbank/shared-core';
import { TransactionManager } from './transaction_manager';

async function startSagaOrchestrator() {
    logger.info('Starting saga-orchestrator...');
    const txManager = new TransactionManager();

    const mockTxId = "TX-9981-ABC";
    
    // Simulate successful transaction flow
    logger.info("--- Simulating Standard Transaction ---");
    txManager.lockTransaction(mockTxId, "ACC-001", 500.00);
    txManager.commitTransaction(mockTxId);

    // Simulate Out-of-Order Network Event (Rollback arrives before Start)
    logger.info("--- Simulating Out-of-Order Rollback ---");
    const outOfOrderTxId = "TX-OUT-404";
    txManager.processRollback(outOfOrderTxId); // Arrives first!
    txManager.lockTransaction(outOfOrderTxId, "ACC-002", 1500.00); // Start event arrives late
}

startSagaOrchestrator().catch(err => logger.error(`Saga Orchestrator Error: ${err}`));
