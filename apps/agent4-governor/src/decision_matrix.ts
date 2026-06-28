import { logger } from '@redbank/shared-core';

type Score = 1 | 2 | 3;

export interface DecisionScores {
    sovereignty: Score;
    apiCustomization: Score;
    sla: Score;
    tco: Score;
}

export class StrategicDecisionHelper {
    private weights = {
        sovereignty: 0.30,
        apiCustomization: 0.20,
        sla: 0.25,
        tco: 0.25
    };

    public evaluateBuildVsBuy(customBuild: DecisionScores, buySaaS: DecisionScores): 'BUILD_CUSTOM' | 'BUY_SAAS' {
        logger.info("Evaluating Build vs Buy matrix...");
        
        const buildScore = (customBuild.sovereignty * this.weights.sovereignty) +
                           (customBuild.apiCustomization * this.weights.apiCustomization) +
                           (customBuild.sla * this.weights.sla) +
                           (customBuild.tco * this.weights.tco);
                           
        const buyScore = (buySaaS.sovereignty * this.weights.sovereignty) +
                         (buySaaS.apiCustomization * this.weights.apiCustomization) +
                         (buySaaS.sla * this.weights.sla) +
                         (buySaaS.tco * this.weights.tco);

        logger.info(`Custom Build Score: ${buildScore.toFixed(2)} | Commercial SaaS Score: ${buyScore.toFixed(2)}`);

        if (buildScore >= buyScore) {
            logger.info("Recommendation: Build Custom is selected (due to strict CBUAE data residency mandates).");
            return 'BUILD_CUSTOM';
        } else {
            logger.info("Recommendation: Buy Commercial SaaS is selected.");
            return 'BUY_SAAS';
        }
    }
}
