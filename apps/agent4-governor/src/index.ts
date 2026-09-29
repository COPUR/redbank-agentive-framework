/** @redbank/agent4-governor: public API (no side effects). The process entry point is `main.ts`. */
export { GovernorAgent } from './agent';
export type { GovernorAgentDeps, GovernorPolicy, GovernanceAssessment, GovernanceResult, GovernanceOutcome } from './agent';
export { createActivities } from './activities';
export { StrategicDecisionHelper, DEFAULT_WEIGHTS } from './decision_matrix';
export type { Decision, DecisionOutcome, DecisionWeights } from './decision_matrix';
export { demoRequest, mockRules } from './fixtures';
export * from './schemas';
