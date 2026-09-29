import type { Logger, TechRadarRing } from '@redbank/shared-core';

export interface DebtAssessment {
    component: string;
    complexity: number;
    riskWeight: number;
    /** Technical Debt Index = complexity × risk weight. */
    tdi: number;
    techRadar: TechRadarRing;
    /** Whether a TECH-DEBT-REFACTOR epic must be raised. */
    raiseEpic: boolean;
}

export interface DebtSignals {
    isMonolith: boolean;
    hasDirectDbCoupling: boolean;
    bypassedCiCd?: boolean;
}

/**
 * Deterministic technical-debt scoring. The model reports what it observed
 * (monolith? direct DB coupling? pipeline bypass?); this code turns the
 * observations into a reproducible index and a Tech Radar ring.
 *
 * Baseline: complexity 5, risk weight 0.2. A monolith adds 10 complexity; direct
 * database coupling raises the risk weight to 1.0 and places the component on
 * HOLD; an out-of-band deployment adds 5 complexity and also forces HOLD.
 */
export class DebtCalculator {
    constructor(private readonly logger?: Logger) {}

    calculateTdi(componentComplexity: number, riskWeight: number): number {
        return componentComplexity * riskWeight;
    }

    analyzeArchitectureDebt(component: string, signals: DebtSignals): DebtAssessment {
        this.logger?.info(`Analyzing tech debt for component: ${component}`);
        let complexity = 5;
        let riskWeight = 0.2;
        let techRadar: TechRadarRing = 'ADOPT';

        if (signals.isMonolith) complexity += 10;
        if (signals.bypassedCiCd) {
            complexity += 5;
            techRadar = 'HOLD';
        }
        if (signals.hasDirectDbCoupling) {
            riskWeight = 1.0;
            techRadar = 'HOLD';
        } else if (signals.isMonolith && techRadar === 'ADOPT') {
            techRadar = 'ASSESS';
        }

        const tdi = this.calculateTdi(complexity, riskWeight);
        const raiseEpic = riskWeight >= 1.0 || techRadar === 'HOLD';
        this.logger?.info(`Calculated Technical Debt Index (TDI): ${tdi.toFixed(2)}`);
        this.logger?.info(`Enterprise Tech Radar assignment: [${techRadar}]`);
        if (raiseEpic) this.logger?.warn('Action plan: raising TECH-DEBT-REFACTOR epic for Strangler Fig decoupling tasks.');

        return { component, complexity, riskWeight, tdi, techRadar, raiseEpic };
    }
}
