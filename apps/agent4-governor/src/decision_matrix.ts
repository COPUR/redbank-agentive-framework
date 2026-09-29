import type { Logger } from '@redbank/shared-core';
import type { DecisionScores } from './schemas';

export type Decision = 'BUILD_CUSTOM' | 'BUY_SAAS';

export interface DecisionWeights {
    sovereignty: number;
    apiCustomization: number;
    sla: number;
    tco: number;
}

/** ARB-ratified weights: Sovereignty 30 %, SLA 25 %, TCO 25 %, Customisation 20 %. */
export const DEFAULT_WEIGHTS: DecisionWeights = { sovereignty: 0.3, apiCustomization: 0.2, sla: 0.25, tco: 0.25 };

export interface DecisionOutcome {
    decision: Decision;
    buildScore: number;
    buyScore: number;
    weights: DecisionWeights;
    /** Absolute score gap; small gaps are worth a second human look. */
    margin: number;
}

/**
 * Deterministic Build-vs-Buy evaluation. The model supplies the scores for the
 * custom option; the weighting and the decision are fixed code so that the
 * outcome is reproducible and auditable.
 */
export class StrategicDecisionHelper {
    private readonly weights: DecisionWeights;

    constructor(
        private readonly logger?: Logger,
        weights: DecisionWeights = DEFAULT_WEIGHTS
    ) {
        const total = weights.sovereignty + weights.apiCustomization + weights.sla + weights.tco;
        if (Math.abs(total - 1) > 1e-9) throw new Error(`Decision weights must sum to 1 (got ${total})`);
        this.weights = weights;
    }

    score(scores: DecisionScores): number {
        return (
            scores.sovereignty * this.weights.sovereignty +
            scores.apiCustomization * this.weights.apiCustomization +
            scores.sla * this.weights.sla +
            scores.tco * this.weights.tco
        );
    }

    evaluateBuildVsBuy(customBuild: DecisionScores, buySaaS: DecisionScores): DecisionOutcome {
        this.logger?.info('Evaluating Build vs Buy matrix...');
        const buildScore = this.score(customBuild);
        const buyScore = this.score(buySaaS);
        this.logger?.info(`Custom Build Score: ${buildScore.toFixed(2)} | Commercial SaaS Score: ${buyScore.toFixed(2)}`);

        const decision: Decision = buildScore >= buyScore ? 'BUILD_CUSTOM' : 'BUY_SAAS';
        this.logger?.info(
            decision === 'BUILD_CUSTOM'
                ? 'Recommendation: Build Custom (strict CBUAE data-residency mandates favour sovereignty).'
                : 'Recommendation: Buy Commercial SaaS.'
        );
        return { decision, buildScore, buyScore, weights: this.weights, margin: Math.abs(buildScore - buyScore) };
    }
}
