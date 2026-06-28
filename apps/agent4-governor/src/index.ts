import { logger, vLLMClient, HitlManager } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { StrategicDecisionHelper, DecisionScores } from './decision_matrix';

async function startAgent4() {
    logger.info('--- Agent 4: AI-Native Governor Executing ---');
    
    const rawMetrics = "Build vs Buy Request: User Contact admin@redbank.ae. SIMULATE_LLM_FAILURE.";
    const sanitizedMetrics = Sanitizer.maskPii(rawMetrics);

    // AI-Native: askLLM inherently handles the Self-Healing Loop and FinOps Cost Tracking
    const llm = new vLLMClient();
    const llmOutput = await llm.askLLM(sanitizedMetrics);
    
    const customBuild: DecisionScores = { sovereignty: llmOutput.sovereignty, apiCustomization: llmOutput.apiCustomization, sla: llmOutput.sla, tco: llmOutput.tco };
    const buySaaS: DecisionScores = { sovereignty: 1, apiCustomization: 2, sla: 3, tco: 1 };

    const matrix = new StrategicDecisionHelper();
    const decision = matrix.evaluateBuildVsBuy(customBuild, buySaaS);
    
    if (decision === 'BUILD_CUSTOM') {
        // Stateful integration: This pause should technically be handled by Temporal.io, 
        // but Agent 4 acts as the Temporal Activity worker invoking the HITL state.
        const approved = await HitlManager.requestHumanApproval("Matrix advises custom CBUAE Sovereign ledger.", "HIGH");
        
        if (approved) {
            logger.info("[Post-Process] CAB Signatures captured. Temporal Workflow Resumed.");
        }
    }
}

startAgent4().catch(err => logger.error(`Agent 4 Error: ${err}`));
