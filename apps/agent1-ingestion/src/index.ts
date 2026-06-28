import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { JamaConnector } from './jama_connector';

async function startAgent1() {
    logger.info('--- Agent 1: AI-Native Ingestion Executing ---');
    
    // 1. Pre-Processing: Sanitize
    const rawWebhook = "JIRA-COR-401: Expose API securely. User PII test: user@redbank.local 4111-2222-3333-4444";
    const sanitizedContext = Sanitizer.maskPii(rawWebhook);

    // 2. Compute-Aware Routing: Use heavy LLM (70B) for complex BIAN domain inference.
    // Note: askLLM automatically utilizes the SemanticCache to bypass GPU if previously asked.
    const llm = new vLLMClient();
    const llmOutput = await llm.askLLM(sanitizedContext);

    // 3. Post-Processing: Deterministic Business Logic
    const connector = new JamaConnector();
    const rtmRecord = await connector.syncJiraToJama({ ticketId: "JIRA-COR-401", ...llmOutput });
    const matrix = connector.generateTraceabilityMatrix([rtmRecord]);
    
    logger.info(`[Post-Process] Final Traceability Matrix generated.`);
}

startAgent1().catch(err => logger.error(`Agent 1 Error: ${err}`));
