import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { DebtCalculator } from './debt_calculator';

async function startAgent5() {
    logger.info('--- Agent 5: Sandwich Pattern Executing ---');
    
    // [STEP 1] Pre-Processing: Extract CDC logs
    const rawCdcLog = "CMDB CDC Event: Monolithic Oracle DB found in legacy zone. DBA PAN: 4111-9999-9999-9999";
    const sanitizedCdcLog = Sanitizer.maskPii(rawCdcLog);
    logger.info(`[Pre-Process] Sanitized CDC Event: ${sanitizedCdcLog}`);

    // [STEP 2] The Meat: Non-Deterministic LLM Inference
    const llm = new vLLMClient();
    const llmOutput = await llm.ask(sanitizedCdcLog);

    // [STEP 3] Post-Processing: Deterministic DORA Debt Calculation
    const calculator = new DebtCalculator();
    if (llmOutput.techRadar === "HOLD") {
        calculator.analyzeArchitectureDebt("Cards_Domain_Oracle_DB", true, true);
    }
    
    logger.info("[Post-Process] Git-driven Semantic Triangle Reconciliation completed.");
}

startAgent5().catch(err => logger.error(`Agent 5 Error: ${err}`));
