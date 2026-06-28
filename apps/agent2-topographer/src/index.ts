import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { SchemaGenerator } from './schema_generator';

async function startAgent2() {
    logger.info('--- Agent 2: Sandwich Pattern Executing ---');
    
    // [STEP 1] Pre-Processing: Gather & Sanitize CMDB Info
    const rawCmdbPayload = "CMDB Query: Extract DB Topologies for User PAN: 4111-1111-1111-1111";
    const sanitizedCmdb = Sanitizer.maskPii(rawCmdbPayload);
    logger.info(`[Pre-Process] Sanitized CMDB Request: ${sanitizedCmdb}`);

    // [STEP 2] The Meat: Non-Deterministic LLM Inference
    const llm = new vLLMClient();
    const llmOutput = await llm.ask(sanitizedCmdb);
    logger.info(`[LLM Output] Suggested DBs: ${llmOutput.recommendedDatabases}`);

    // [STEP 3] Post-Processing: Deterministic DDL Generation
    const generator = new SchemaGenerator();
    const accountSql = generator.generateAccountSchema();
    const cardSql = generator.generateCardSchema();
    
    logger.info(`[Post-Process] Output SQL:\n${accountSql}\n\n${cardSql}`);
}

startAgent2().catch(err => logger.error(`Agent 2 Error: ${err}`));
