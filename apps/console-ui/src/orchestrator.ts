import { z } from 'zod';
import type { ApprovalDecision, FetchLike, Logger } from '@redbank/shared-core';
import { JsonHttpClient, RemoteCallError } from '@redbank/shared-core';
import type { WorkflowStateLike } from './approvals';

export interface ConsoleOrchestratorOptions {
    baseUrl: string;
    serviceToken: string;
    serviceName?: string;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
    logger?: Logger;
}

const StateSchema = z
    .object({
        workflowId: z.string(),
        workflow: z.string(),
        status: z.string(),
        currentStep: z.number().int(),
        parent: z.object({ workflowId: z.string(), step: z.string().optional() }).passthrough().optional(),
        awaiting: z.record(z.unknown()).optional(),
        outputs: z.record(z.unknown()).default({}),
        history: z.array(z.object({ at: z.string(), event: z.string(), step: z.string().optional(), detail: z.string().optional() }).passthrough()).default([]),
        input: z.unknown().optional(),
        haltReason: z.string().optional(),
        error: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string()
    })
    .passthrough();

const SummarySchema = z
    .object({
        workflowId: z.string(),
        workflow: z.string(),
        status: z.string(),
        currentStep: z.number().int(),
        steps: z.number().int().optional(),
        parent: z.object({ workflowId: z.string(), step: z.string().optional() }).passthrough().optional(),
        awaiting: z.record(z.unknown()).optional(),
        haltReason: z.string().optional(),
        error: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string()
    })
    .passthrough();
export type WorkflowSummaryLike = z.infer<typeof SummarySchema>;

const ListSchema = z.object({ workflows: z.array(SummarySchema) });
const GetSchema = z.object({ workflowId: z.string(), state: StateSchema });
const DecisionResponseSchema = z.object({ workflowId: z.string(), requestId: z.string(), status: z.string() });

/**
 * The console's view of the orchestrator API (service token; the browser never
 * holds it). Reads are unfiltered — the console is an internal tool for the
 * people who decide — and every decision it delivers names the human and the
 * channel (`console-sso`), so the orchestrator's evidence rule still applies.
 */
export class ConsoleOrchestratorClient {
    private readonly client: JsonHttpClient;

    constructor(private readonly options: ConsoleOrchestratorOptions) {
        this.client = new JsonHttpClient({
            baseUrl: options.baseUrl,
            serviceToken: options.serviceToken,
            serviceName: options.serviceName ?? 'console-ui',
            timeoutMs: options.timeoutMs ?? 10_000,
            retries: 1,
            fetchImpl: options.fetchImpl
        });
    }

    async list(): Promise<WorkflowSummaryLike[]> {
        const response = await this.client.get('/v1/workflows', ListSchema);
        return response.workflows;
    }

    async get(workflowId: string): Promise<WorkflowStateLike | null> {
        try {
            const response = await this.client.get(`/v1/workflows/${encodeURIComponent(workflowId)}`, GetSchema);
            return response.state as WorkflowStateLike;
        } catch (error) {
            if (error instanceof RemoteCallError && error.status === 404) return null;
            throw error;
        }
    }

    /** Full states of every workflow (the list gives summaries only). Failures of single reads are skipped, not fatal. */
    async states(): Promise<WorkflowStateLike[]> {
        const summaries = await this.list();
        const states = await Promise.all(
            summaries.map(async (summary) => {
                try {
                    return await this.get(summary.workflowId);
                } catch (error) {
                    this.options.logger?.warn(`[Console] could not read workflow ${summary.workflowId}: ${error instanceof Error ? error.message : String(error)}`);
                    return null;
                }
            })
        );
        return states.filter((state): state is WorkflowStateLike => state !== null);
    }

    async decide(decision: ApprovalDecision): Promise<{ workflowId: string; requestId: string; status: string }> {
        return this.client.post(`/v1/approvals/${encodeURIComponent(decision.requestId)}`, { decision }, DecisionResponseSchema);
    }

    async recover(workflowId: string): Promise<{ workflowId: string; status: string }> {
        const response = await this.client.post(`/v1/workflows/${encodeURIComponent(workflowId)}/recover`, {}, z.object({ workflowId: z.string(), state: z.object({ status: z.string() }).passthrough() }));
        return { workflowId: response.workflowId, status: response.state.status };
    }
}
