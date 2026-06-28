import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { StrategicDecisionHelper, DecisionScores } from './decision_matrix';

async function startAgent4() {
    logger.info('--- Agent 4: Sandwich Pattern Executing ---');
    
    // [STEP 1] Pre-Processing: Deterministic Metrics Aggregation
    const rawMetrics = "Build vs Buy Request: User Contact admin@redbank.ae";
    const sanitizedMetrics = Sanitizer.maskPii(rawMetrics);
    logger.info(`[Pre-Process] Sanitized Matrix Data: ${sanitizedMetrics}`);

    // [STEP 2] The Meat: Non-Deterministic LLM Inference
    const llm = new vLLMClient();
    const llmOutput = await llm.ask("Evaluate Build vs Buy");
    
    // Convert LLM output to typesafe object
    const customBuild: DecisionScores = { sovereignty: llmOutput.sovereignty, apiCustomization: llmOutput.apiCustomization, sla: llmOutput.sla, tco: llmOutput.tco };
    const buySaaS: DecisionScores = { sovereignty: 1, apiCustomization: 2, sla: 3, tco: 1 }; // Baseline for SaaS

    // [STEP 3] Post-Processing: Deterministic Matrix Math
    const matrix = new StrategicDecisionHelper();
    const decision = matrix.evaluateBuildVsBuy(customBuild, buySaaS);
    
    logger.info(`[Post-Process] Decision Formulated: ${decision}. Ready for CAB IdP signatures.`);
}

startAgent4().catch(err => logger.error(`Agent 4 Error: ${err}`));
