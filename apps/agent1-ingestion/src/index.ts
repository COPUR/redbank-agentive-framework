import { logger } from '@redbank/shared-core';
import { JamaConnector } from './jama_connector';

async function startAgent1() {
    logger.info('Starting agent1-ingestion (Context Collector)...');
    
    const connector = new JamaConnector();
    
    // Simulate an incoming Confluence/Jira webhook payload
    const mockJiraWebhook = {
        ticketId: "JIRA-COR-401",
        description: "Expose Account Balance API securely",
        bianDomain: "Consumer Account Service Domain"
    };

    logger.info(`Intercepted PRD: ${mockJiraWebhook.description}`);
    
    const rtmRecord = await connector.syncJiraToJama(mockJiraWebhook);
    
    const matrix = connector.generateTraceabilityMatrix([rtmRecord]);
    logger.info(`Final Traceability Matrix Output: \n${matrix}`);
}

startAgent1().catch(err => logger.error(`Agent 1 Error: ${err}`));
