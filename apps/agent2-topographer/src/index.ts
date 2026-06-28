import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { SchemaGenerator } from './schema_generator';

async function startAgent2() {
    logger.info('--- Agent 2: AI-Native Topographer Executing ---');
    
    const rawCmdbPayload = "CMDB Query: Extract DB Topologies for User PAN: 4111-1111-1111-1111";
    const sanitizedCmdb = Sanitizer.maskPii(rawCmdbPayload);

    const llm = new vLLMClient();
    
    // Compute-Aware Routing: Use SLM (8B) for simple CMDB extraction (Fast, Cheap)
    const slmOutput = await llm.askSLM(sanitizedCmdb);
    logger.info(`[SLM Extraction] Extracted entities: ${slmOutput.recommendedDatabases}`);

    // Compute-Aware Routing: Use LLM (70B) for complex Architectural Split reasoning (Slow, Expensive)
    const llmOutput = await llm.askLLM("Determine topological split for " + slmOutput.recommendedDatabases);
    logger.info(`[LLM Reasoning] Topological recommendation generated.`);

    const generator = new SchemaGenerator();
    const accountSql = generator.generateAccountSchema();
    const cardSql = generator.generateCardSchema();
    
    logger.info(`[Post-Process] SQL generated successfully.`);
}

startAgent2().catch(err => logger.error(`Agent 2 Error: ${err}`));
