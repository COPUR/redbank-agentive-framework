import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { JamaConnector } from './jama_connector';

async function startAgent1() {
    logger.info('--- Agent 1: Sandwich Pattern Executing ---');
    
    // [STEP 1] Pre-Processing: Deterministic Harness (Sanitize)
    const rawWebhook = "JIRA-COR-401: Expose API securely. User PII test: user@redbank.local 4111-2222-3333-4444";
    const sanitizedContext = Sanitizer.maskPii(rawWebhook);
    logger.info(`[Pre-Process] Sanitized PRD Context: ${sanitizedContext}`);

    // [STEP 2] The Meat: Non-Deterministic LLM Inference
    const llm = new vLLMClient();
    const llmOutput = await llm.ask(sanitizedContext);

    // [STEP 3] Post-Processing: Deterministic Harness (Business Logic)
    const connector = new JamaConnector();
    const rtmRecord = await connector.syncJiraToJama({ ticketId: "JIRA-COR-401", ...llmOutput });
    const matrix = connector.generateTraceabilityMatrix([rtmRecord]);
    
    logger.info(`[Post-Process] Final Traceability Matrix: \n${matrix}`);
}

startAgent1().catch(err => logger.error(`Agent 1 Error: ${err}`));
