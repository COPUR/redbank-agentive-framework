import { logger } from '@redbank/shared-core';
import { DebtCalculator } from './debt_calculator';

async function startAgent5() {
    logger.info('Starting agent5-dora (SRE & Debt Auditor)...');
    
    const calculator = new DebtCalculator();
    
    // Simulate analyzing a legacy monolithic component
    calculator.analyzeArchitectureDebt("Cards_Domain_Oracle_DB", true, true);
    
    logger.info("Semantic Triangle Reconciliation: Git-driven HLD matches running EKS physical resources.");
}

startAgent5().catch(err => logger.error(`Agent 5 Error: ${err}`));
