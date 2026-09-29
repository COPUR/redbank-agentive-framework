/** @redbank/agent-gateway: public API (no side effects). The process entry point is `main.ts`. */
export { createGatewayServer, listen } from './server';
export type { GatewayServerDeps } from './server';
export { InMemoryIntentDispatcher } from './dispatcher';
export { OrchestratorClient } from './orchestrator_client';
export type { OrchestratorClientOptions } from './orchestrator_client';
export { RegistryApprovalSink, CompositeApprovalSink } from './approval_sinks';
export type { ApprovalSink, DeliveryResult, WorkflowReader, WorkflowView } from './ports';
