import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { DebtCalculator } from './debt_calculator';

async function startAgent5() {
    logger.info('--- Agent 5: AI-Native Auditor Executing ---');
    
    const rawCdcLog = "CMDB CDC Event: Monolithic Oracle DB found. DBA PAN: 4111-9999-9999-9999";
    const sanitizedCdcLog = Sanitizer.maskPii(rawCdcLog);

    const llm = new vLLMClient();
    const llmOutput = await llm.askLLM(sanitizedCdcLog);

    const calculator = new DebtCalculator();
    if (llmOutput.techRadar === "HOLD") {
        calculator.analyzeArchitectureDebt("Cards_Domain_Oracle_DB", true, true);
    }
    
    logger.info("[Temporal Activity] Agent 5 Debt Calculation Completed.");
}

startAgent5().catch(err => logger.error(`Agent 5 Error: ${err}`));
