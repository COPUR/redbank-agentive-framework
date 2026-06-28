import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { TraGenerator } from './tra_generator';

async function startAgent3() {
    logger.info('--- Agent 3: Sandwich Pattern Executing ---');
    
    // [STEP 1] Pre-Processing: Gather LLD payload
    const rawLld = "LLD Payload: CDE_DIRECT_ACCESS for card token bypassing FAPI2.";
    const sanitizedLld = Sanitizer.maskPii(rawLld);
    logger.info(`[Pre-Process] Sanitized LLD: ${sanitizedLld}`);

    // [STEP 2] The Meat: Non-Deterministic LLM Inference (Semantic Validation)
    const llm = new vLLMClient();
    const llmOutput = await llm.ask(sanitizedLld);

    // [STEP 3] Post-Processing: Deterministic Hard-Stop Generation
    if (!llmOutput.isValid) {
        const scoper = new TraGenerator();
        const mockLldEvent = { service: "CardService", databaseQuery: "CDE_DIRECT_ACCESS", hasFapi2: false };
        const report = scoper.analyzeLldSecurity(mockLldEvent);
        
        logger.info(`[Post-Process] TRA Report Triggered: \n${JSON.stringify(report, null, 2)}`);
    }
}

startAgent3().catch(err => logger.error(`Agent 3 Error: ${err}`));
