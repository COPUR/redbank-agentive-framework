/** @redbank/domain-agent: public API (no side effects). The process entry point is `main.ts`. */
export { DomainDeveloperAgent, writeScaffold } from './agent';
export type { DomainDeveloperDeps, DesignResult, DevelopResult } from './agent';
export { createDomainActivities } from './activities';
export type { DomainActivityOptions } from './activities';
export { demoDesign, demoRequest, mockRules } from './fixtures';
export { ScaffoldGenerator, commandPath, queryPath, topicFor, pascal, camel, kebab, snake, plural } from './generator';
export type { GeneratorOptions } from './generator';
export { applyDomainPolicy, fingerprintOf } from './policy';
export * from './schemas';
