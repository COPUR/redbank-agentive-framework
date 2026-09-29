/** @redbank/console-ui: public API (no side effects). The process entry point is `main.ts`. */
export { createConsoleServer, timelineOf, resolvePublicDir } from './server';
export type { ConsoleServerDeps, TimelineRow } from './server';
export { ConsoleOrchestratorClient } from './orchestrator';
export type { ConsoleOrchestratorOptions, WorkflowSummaryLike } from './orchestrator';
export { toPendingApproval, isPendingApproval, decisionsOf, assignmentComment } from './approvals';
export type { PendingApproval, ApprovalDetail, ApprovalKind, DecisionRecord, WorkflowStateLike, DesignSummary, ScanSummary, TermIssue } from './approvals';
export { parsePrometheusText, sumBy, histogramQuantile, scrapeService, observe, summarise } from './metrics';
export type { MetricSample, ServiceTarget, ServiceSnapshot, ObservationSnapshot, TierFigures, ScrapeOptions } from './metrics';
export { resolveUser } from './identity';
export type { IdentityOptions, ConsoleUser } from './identity';
