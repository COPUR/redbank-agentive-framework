/** @redbank/agent3-scoper: public API (no side effects). The process entry point is `main.ts`. */
export { ScoperAgent } from './agent';
export type { ScoperAgentDeps, ScoperPolicy, ScoperResult } from './agent';
export { createActivities } from './activities';
export { compliantSubmission, demoSubmission, mockRules } from './fixtures';
export { TraGenerator } from './tra_generator';
export type { TraReport } from './tra_generator';
export * from './schemas';
