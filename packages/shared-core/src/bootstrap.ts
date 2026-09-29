import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { ScriptedRule } from './adapters/llm/scripted_llm';
import { createSqlExecutor, type SqlConnection } from './adapters/sql/pg_executor';
import { loadConfig, type RuntimeConfig } from './config';
import { errorMessage } from './errors';
import { createActivityServer } from './http/activity_server';
import { closeServer, JsonRouter, listen } from './http/server';
import { ServiceAuth } from './http/service_auth';
import { ConsoleLogger, type Logger, type Redactor } from './logger';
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
     * Opens the database connection for `DATABASE_URL` in live mode (default: node-postgres through
     * `createSqlExecutor`). Ignored when `sqlExecutor` is given. Tests inject a fake.
     */
    sqlFactory?: (databaseUrl: string, logger: Logger) => Promise<SqlConnection>;
    /**
     * Activities this agent offers to the orchestrator. With `AGENT_MODE=serve` the
     * process exposes them over HTTP (`POST /v1/activities/:name`) instead of running `main`.
     */
    activities?: (runtime: Runtime) => ActivityHandlers | ActivityRegistry;
    /** Extra fields for the activity server's /healthz (serve mode). */
    describe?: (runtime: Runtime) => Record<string, string>;
    /** Extra HTTP routes on the activity server (serve mode), e.g. a webhook receiver. */
    routes?: (runtime: Runtime, router: JsonRouter) => void;
    /**
     * Background work started when the worker serves (subscriptions, pollers); returns the
     * function that stops it. Serve mode only.
     */
    background?: (runtime: Runtime) => Promise<() => Promise<void> | void>;
    /** Resolves when the service should stop (defaults to SIGINT/SIGTERM). Serve mode only. */
    shutdownSignal?: Promise<void>;
    /** Called once the activity server listens (tests, supervisors). Serve mode only. */
    onListening?: (info: { port: number; server: Server }) => void;
    /**
     * Install `unhandledRejection` / `uncaughtException` handlers for the duration of the run
     * (default true): the error is logged with the agent's redactor, the run ends FAILED (exit
     * code 1) and, in serve mode, the server stops so the platform restarts a healthy process.
     */
    processFailureHandlers?: boolean;
    /** Where process-level failures are observed (default `process`); tests pass an emitter. */
    failureSource?: FailureSource;
}

/** The slice of `process` the failure handlers use. */
export interface FailureSource {
    on(event: 'unhandledRejection' | 'uncaughtException', listener: (...args: unknown[]) => void): unknown;
    off(event: 'unhandledRejection' | 'uncaughtException', listener: (...args: unknown[]) => void): unknown;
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
    const { agentId: _ignored, env: _env, exit, mockRules, redactor, activities, describe, routes, background, shutdownSignal, onListening, sqlFactory, processFailureHandlers, failureSource, ...runtimeOptions } = options;
    const database = await connectDatabase(config, options, sqlFactory);
    const runtime = createRuntime(config, { ...runtimeOptions, mockRules, redactor, sqlExecutor: runtimeOptions.sqlExecutor ?? database?.sql });
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    let outcome: AgentOutcome = 'SUCCESS';
    let notes: string[] = [];
    const serve = config.agent.mode === 'serve' && activities !== undefined;

    runtime.logger.info(`--- ${config.agentId}: run ${runId} starting (${config.mode} mode, ${serve ? 'serve' : 'demo'}) ---`);
    const failures = processFailureHandlers === false ? undefined : installProcessFailureHandlers(runtime.logger, failureSource);
    try {
        const stop = serve && failures ? Promise.race([shutdownSignal ?? waitForSignal(), failures.fatal]) : shutdownSignal;
        const result = serve ? await serveActivities(runtime, activities!, { describe, routes, background, shutdownSignal: stop, onListening }) : await main(runtime);
        if (result) {
            outcome = result.outcome;
            notes = result.notes ?? [];
        }
        if (failures?.failed()) {
            outcome = 'FAILED';
            notes = [...notes, `stopped after an unhandled error: ${failures.reason()}`];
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
    await database?.close();
    failures?.uninstall();

    if (outcome === 'FAILED') process.exitCode = 1;
    if (options.exit) process.exit(outcome === 'FAILED' ? 1 : 0);
    return summary;
}

/**
 * Live mode with `DATABASE_URL` opens the pool that backs the pgvector cache, the
 * regulatory corpus and the kill switch's memory freeze; a database that cannot be
 * reached or a missing driver is a configuration error (fail closed). Mock mode never
 * connects: every adapter has an in-process implementation.
 */
async function connectDatabase(config: RuntimeConfig, options: BootstrapOptions, factory: BootstrapOptions['sqlFactory']): Promise<SqlConnection | undefined> {
    if (options.sqlExecutor || config.mode !== 'live' || !config.cache.databaseUrl) return undefined;
    const logger: Logger = options.logger ?? new ConsoleLogger({ level: config.logLevel, redactor: options.redactor, context: { agent: config.agentId } });
    return (factory ?? ((url, log) => createSqlExecutor(url, { logger: log, applicationName: config.agentId })))(config.cache.databaseUrl, logger);
}

interface ServeOptions {
    describe?: (runtime: Runtime) => Record<string, string>;
    routes?: (runtime: Runtime, router: JsonRouter) => void;
    background?: (runtime: Runtime) => Promise<() => Promise<void> | void>;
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
        describe: () => ({ ...runtime.describe(), ...(options.describe?.(runtime) ?? {}) }),
        routes: options.routes ? (router) => options.routes!(runtime, router) : undefined
    });
    const port = await listen(server, config.agent.port);
    const names = handlers instanceof ActivityRegistry ? handlers.names() : Object.keys(handlers);
    runtime.logger.info(`[Worker] ${config.agentId} serving ${names.length} activity(ies) on port ${port}: ${names.join(', ')}`);
    const stopBackground = options.background ? await options.background(runtime) : undefined;
    options.onListening?.({ port, server });

    await (options.shutdownSignal ?? waitForSignal());
    runtime.logger.info(`[Worker] ${config.agentId} stopping`);
    await stopBackground?.();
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

export interface ProcessFailureHandlers {
    /** Resolves when an unhandled error was observed (serve mode stops on it). */
    fatal: Promise<void>;
    failed(): boolean;
    reason(): string | undefined;
    uninstall(): void;
}

/**
 * Unhandled promise rejections and uncaught exceptions are programming errors the
 * process cannot reason about: they are logged once, the run is marked FAILED and a
 * long-running service stops instead of limping on with unknown state.
 */
export function installProcessFailureHandlers(logger: Logger, source: FailureSource = process): ProcessFailureHandlers {
    let failure: string | undefined;
    let resolveFatal: () => void = () => undefined;
    const fatal = new Promise<void>((resolve) => {
        resolveFatal = resolve;
    });
    const onRejection = (reason: unknown) => {
        failure ??= `unhandled rejection: ${errorMessage(reason)}`;
        logger.error(`[Process] ${failure}`, { error: reason });
        resolveFatal();
    };
    const onException = (error: unknown) => {
        failure ??= `uncaught exception: ${errorMessage(error)}`;
        logger.error(`[Process] ${failure}`, { error });
        resolveFatal();
    };
    source.on('unhandledRejection', onRejection);
    source.on('uncaughtException', onException);
    return {
        fatal,
        failed: () => failure !== undefined,
        reason: () => failure,
        uninstall: () => {
            source.off('unhandledRejection', onRejection);
            source.off('uncaughtException', onException);
        }
    };
}
