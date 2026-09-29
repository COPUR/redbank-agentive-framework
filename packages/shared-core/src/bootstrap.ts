import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { ScriptedRule } from './adapters/llm/scripted_llm';
import { loadConfig } from './config';
import { errorMessage } from './errors';
import { createActivityServer } from './http/activity_server';
import { closeServer, listen } from './http/server';
import { ServiceAuth } from './http/service_auth';
import type { Redactor } from './logger';
import { ActivityRegistry, type ActivityHandlers } from './ports/activities';
import { Topics } from './ports/events';
import { createRuntime, type Runtime, type RuntimeOptions } from './runtime';
import type { AgentRunSummary } from './schema/domain';

export interface BootstrapOptions extends Omit<RuntimeOptions, 'mockRules' | 'redactor'> {
    agentId: string;
    /** Fixtures used by the scripted provider in mock mode. */
    mockRules?: ScriptedRule[];
    /** PII redactor applied to every log line (wire `Sanitizer.maskPii`). */
    redactor?: Redactor;
    env?: NodeJS.ProcessEnv;
    /** Exit the process when done (default: only set `process.exitCode`). */
    exit?: boolean;
    /**
     * Activities this agent offers to the orchestrator. With `AGENT_MODE=serve` the
     * process exposes them over HTTP (`POST /v1/activities/:name`) instead of running `main`.
     */
    activities?: (runtime: Runtime) => ActivityHandlers | ActivityRegistry;
    /** Extra fields for the activity server's /healthz (serve mode). */
    describe?: (runtime: Runtime) => Record<string, string>;
    /** Resolves when the service should stop (defaults to SIGINT/SIGTERM). Serve mode only. */
    shutdownSignal?: Promise<void>;
    /** Called once the activity server listens (tests, supervisors). Serve mode only. */
    onListening?: (info: { port: number; server: Server }) => void;
}

export type AgentOutcome = AgentRunSummary['outcome'];

export interface AgentMainResult {
    outcome: AgentOutcome;
    notes?: string[];
}

/**
 * Composition-root helper shared by every agent entry point:
 * configuration → runtime → main → audit event + FinOps summary → exit code.
 *
 * In serve mode (`AGENT_MODE=serve`) an agent that declares `activities` runs
 * as a worker: the activities are served over HTTP until the process is told
 * to stop, and the run summary covers everything executed meanwhile.
 */
export async function bootstrapAgent(options: BootstrapOptions, main: (runtime: Runtime) => Promise<AgentMainResult | void>): Promise<AgentRunSummary> {
    const config = loadConfig(options.env ?? process.env, { defaultAgentId: options.agentId });
    const { agentId: _ignored, env: _env, exit, mockRules, redactor, activities, describe, shutdownSignal, onListening, ...runtimeOptions } = options;
    const runtime = createRuntime(config, { ...runtimeOptions, mockRules, redactor });
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    let outcome: AgentOutcome = 'SUCCESS';
    let notes: string[] = [];
    const serve = config.agent.mode === 'serve' && activities !== undefined;

    runtime.logger.info(`--- ${config.agentId}: run ${runId} starting (${config.mode} mode, ${serve ? 'serve' : 'demo'}) ---`);
    try {
        const result = serve ? await serveActivities(runtime, activities!, { describe, shutdownSignal, onListening }) : await main(runtime);
        if (result) {
            outcome = result.outcome;
            notes = result.notes ?? [];
        }
    } catch (error) {
        outcome = 'FAILED';
        notes = [errorMessage(error)];
        runtime.logger.error(`${config.agentId} failed: ${errorMessage(error)}`, { error });
    }

    const totals = runtime.costs.totals();
    const summary: AgentRunSummary = {
        agentId: config.agentId,
        runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        outcome,
        costUsd: totals.totalUsd,
        cacheHits: totals.cacheHits,
        notes
    };
    try {
        await runtime.events.publish(Topics.AGENT_AUDIT, 'agent.run.completed', summary, { key: config.agentId });
    } catch (error) {
        runtime.logger.warn('Failed to publish run summary', { error });
    }
    runtime.logger.info(
        `[FinOps] Run summary: ${totals.calls} inference call(s), $${totals.totalUsd.toFixed(4)} USD attributed, ${totals.cacheHits} cache hit(s) saving $${totals.savedUsd.toFixed(4)}.`
    );
    runtime.logger.info(`--- ${config.agentId}: run ${runId} ${outcome} ---`);
    await runtime.close();

    if (outcome === 'FAILED') process.exitCode = 1;
    if (options.exit) process.exit(outcome === 'FAILED' ? 1 : 0);
    return summary;
}

interface ServeOptions {
    describe?: (runtime: Runtime) => Record<string, string>;
    shutdownSignal?: Promise<void>;
    onListening?: (info: { port: number; server: Server }) => void;
}

async function serveActivities(runtime: Runtime, build: NonNullable<BootstrapOptions['activities']>, options: ServeOptions): Promise<AgentMainResult> {
    const config = runtime.config;
    const handlers = build(runtime);
    const server = createActivityServer({
        activities: handlers,
        logger: runtime.logger,
        auth: new ServiceAuth({ token: runtime.serviceToken }),
        agentId: config.agentId,
        describe: () => ({ ...runtime.describe(), ...(options.describe?.(runtime) ?? {}) })
    });
    const port = await listen(server, config.agent.port);
    const names = handlers instanceof ActivityRegistry ? handlers.names() : Object.keys(handlers);
    runtime.logger.info(`[Worker] ${config.agentId} serving ${names.length} activity(ies) on port ${port}: ${names.join(', ')}`);
    options.onListening?.({ port, server });

    await (options.shutdownSignal ?? waitForSignal());
    runtime.logger.info(`[Worker] ${config.agentId} stopping`);
    await closeServer(server);
    return { outcome: 'SUCCESS', notes: [`served ${names.length} activity(ies) on port ${port}`] };
}

/** Resolves on SIGINT or SIGTERM. */
export function waitForSignal(): Promise<void> {
    return new Promise((resolve) => {
        const stop = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
    });
}
