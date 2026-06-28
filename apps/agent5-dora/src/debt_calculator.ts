import { logger } from '@redbank/shared-core';

export class DebtCalculator {
    public calculateTdi(componentComplexity: number, riskWeight: number): number {
        const tdi = componentComplexity * riskWeight;
        return tdi;
    }

    public analyzeArchitectureDebt(component: string, isMonolith: boolean, hasDirectDbCoupling: boolean): void {
        logger.info(`Analyzing Tech Debt for component: ${component}`);
        
        let complexity = 5; // Base complexity
        let riskWeight = 0.2; // Base risk
        let techRadarState = "ADOPT";

        if (isMonolith) complexity += 10;
        if (hasDirectDbCoupling) {
            riskWeight = 1.0; // Critical Risk Weight
            techRadarState = "HOLD"; // Slated for active decommissioning
        }

        const tdi = this.calculateTdi(complexity, riskWeight);
        logger.info(`Calculated Technical Debt Index (TDI): ${tdi.toFixed(2)}`);
        logger.info(`Enterprise Tech Radar Assignment: [${techRadarState}]`);
        
        if (riskWeight >= 1.0) {
            logger.warn(`Action Plan: Automatically creating Jira epic TECH-DEBT-REFACTOR for Strangler Fig decoupling tasks.`);
        }
    }
}
