import { z } from 'zod';
import type { ApprovalDecision, DispatchResult, FetchLike, IntentDispatcher, IntentEnvelope, Logger } from '@redbank/shared-core';
import { errorMessage, JsonHttpClient, RemoteCallError } from '@redbank/shared-core';
import type { ApprovalSink, DeliveryResult, WorkflowReader, WorkflowView } from './ports';

export interface OrchestratorClientOptions {
    baseUrl: string;
    serviceToken: string;
    serviceName?: string;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
    logger?: Logger;
}

const WorkflowStateSchema = z
    .object({
        workflowId: z.string(),
        workflow: z.string(),
        status: z.string(),
        currentStep: z.number().int(),
        awaiting: z
            .discriminatedUnion('type', [
                z.object({ type: z.literal('approval'), requestId: z.string(), context: z.string(), riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']) }),
                z.object({ type: z.literal('children'), workflowIds: z.array(z.string()), context: z.string() })
            ])
            .optional(),
        haltReason: z.string().optional(),
        error: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string()
    })
    .passthrough();

const StartResponseSchema = z.object({ workflowId: z.string(), state: WorkflowStateSchema });
const GetResponseSchema = z.object({ workflowId: z.string(), summary: z.object({ steps: z.number().int().optional() }).passthrough().optional(), state: WorkflowStateSchema });
const ApprovalResponseSchema = z.object({ workflowId: z.string(), requestId: z.string(), status: z.string() });

/**
 * The gateway's view of the orchestrator over the interim HTTP API:
 * intents become workflow instances (`wf-<intentId>`, so a retried submission
 * cannot start a second workflow), approvals are delivered by request id, and
 * clients can read the public projection of their workflow.
 */
export class OrchestratorClient implements IntentDispatcher, ApprovalSink, WorkflowReader {
    readonly name = 'orchestrator-http';
    private readonly client: JsonHttpClient;

    constructor(private readonly options: OrchestratorClientOptions) {
        this.client = new JsonHttpClient({
            baseUrl: options.baseUrl,
            serviceToken: options.serviceToken,
            serviceName: options.serviceName ?? 'agent-gateway',
            timeoutMs: options.timeoutMs ?? 10_000,
            retries: 1,
            fetchImpl: options.fetchImpl
        });
    }

    async dispatch(envelope: IntentEnvelope): Promise<DispatchResult> {
        const workflowId = `wf-${envelope.intentId}`;
        // Attachments travel inside the workflow input (the gateway only admits them with an object payload).
        const input = envelope.attachments?.length && typeof envelope.payload === 'object' && envelope.payload !== null ? { ...(envelope.payload as Record<string, unknown>), attachments: envelope.attachments } : envelope.payload;
        try {
            const response = await this.client.post('/v1/workflows', { workflow: envelope.intent, input, workflowId }, StartResponseSchema);
            this.options.logger?.info(`[Gateway] Intent '${envelope.intent}' accepted by the orchestrator → workflow ${response.workflowId} (${response.state.status})`, { jkt: envelope.submittedBy.jkt });
            return { accepted: true, workflowId: response.workflowId };
        } catch (error) {
            if (error instanceof RemoteCallError && error.status !== undefined && error.status < 500) {
                // Unknown intent, invalid payload, duplicate id: the caller's problem, reported verbatim.
                return { accepted: false, reason: `${error.code}${error.detail ? `: ${error.detail}` : ''}` };
            }
            this.options.logger?.error(`[Gateway] Orchestrator unreachable: ${errorMessage(error)}`);
            throw error;
        }
    }

    async deliver(decision: ApprovalDecision): Promise<DeliveryResult> {
        try {
            const response = await this.client.post(`/v1/approvals/${encodeURIComponent(decision.requestId)}`, { decision }, ApprovalResponseSchema);
            return { delivered: true, target: this.name, workflowId: response.workflowId, status: response.status };
        } catch (error) {
            if (error instanceof RemoteCallError && error.status === 404) return { delivered: false, reason: 'unknown' };
            if (error instanceof RemoteCallError && error.status === 409) return { delivered: false, reason: 'already-decided' };
            throw error;
        }
    }

    async get(workflowId: string): Promise<WorkflowView | null> {
        try {
            const response = await this.client.get(`/v1/workflows/${encodeURIComponent(workflowId)}`, GetResponseSchema);
            const { state } = response;
            return {
                workflowId: state.workflowId,
                workflow: state.workflow,
                status: state.status,
                currentStep: state.currentStep,
                steps: response.summary?.steps,
                awaiting: state.awaiting,
                haltReason: state.haltReason,
                error: state.error,
                createdAt: state.createdAt,
                updatedAt: state.updatedAt
            };
        } catch (error) {
            if (error instanceof RemoteCallError && error.status === 404) return null;
            throw error;
        }
    }
}
