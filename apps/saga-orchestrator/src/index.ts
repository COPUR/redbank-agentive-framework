import { logger, KafkaManager } from '@redbank/shared-core';
import { TransactionManager } from './transaction_manager';

async function startSagaOrchestrator() {
    logger.info('Starting saga-orchestrator event listener...');
    const txManager = new TransactionManager();
    const kafka = new KafkaManager('saga-orchestrator-pod');
    
    await kafka.connectConsumer('saga-group');
    
    // Simulate consuming from Kafka
    await kafka.subscribeToTopic('saga-tx-events', (message: any) => {
        logger.info(`[Kafka Consumer] Received message: ${JSON.stringify(message)}`);
        
        if (message.eventName === 'TxStarted') {
            txManager.lockTransaction(message.payload.txId, message.payload.accountId, message.payload.amount);
        } else if (message.eventName === 'TxRollback') {
            txManager.processRollback(message.payload.txId);
        }
    });

    // Fire mock events to test the implementation directly
    const mockTxId = "TX-8888-EVT";
    logger.info("--- Processing Kafka Events ---");
    txManager.lockTransaction(mockTxId, "ACC-KAFKA-1", 100.00);
    txManager.commitTransaction(mockTxId);
}

startSagaOrchestrator().catch(err => logger.error(`Saga Orchestrator Error: ${err}`));
