import { resolve } from 'node:path';
import type { ActivityExecutor, Runtime } from '@redbank/shared-core';
import { bootstrapAgent, closeServer, CompositeActivityExecutor, GitHubGitProvider, HttpActivityInvoker, listen, LocalActivityExecutor, ServiceAuth, waitForSignal, type GitProvider } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { DurableWorkflowRuntime, type ChildWorkflowStarter } from './runtime';
import { createOrchestratorServer } from './server';
import { FileStateStore } from './state_store';
import { DevelopDomainMicroservice } from './workflows/develop_domain_microservice';
import { DevelopEstate, demoEstateIntent } from './workflows/develop_estate';
import { createLocalActivities } from './workflows/local_activities';
import { createDemoActivities, demoIntent, ProvisionSovereignLedger } from './workflows/provision_sovereign_ledger';

const ORCHESTRATOR_VERSION = '2.3.0';
const WORKFLOWS = [ProvisionSovereignLedger, DevelopDomainMicroservice, DevelopEstate];

/**
 * Orchestrator entry point (interim durable runtime; Temporal.io is the target).
 *
 *   AGENT_MODE=demo  (default) runs two scenarios on scripted stand-ins: the intent workflow that
 *                    suspends on the CAB approval and is resumed by a *new* runtime on the same state
 *                    directory, then an estate fan-out into per-domain child workflows.
 *   AGENT_MODE=serve exposes the workflow API (start / signal / recover / approvals) and executes
 *                    agent activities on the workers listed in AGENT_ENDPOINTS (or on scripted
 *                    stand-ins in mock mode when none are configured).
 */
bootstrapAgent({ agentId: 'temporal-orchestrator', redactor: Sanitizer.maskPii }, async (runtime) => {
    const config = runtime.config;
    const stateDir = resolve(config.orchestrator.stateDir);
    const callbackHint = `${config.gateway.publicUrl}/v1/approvals/{requestId}`;
    const scaffoldDir = process.env.GENERATED_DIR ? resolve(process.env.GENERATED_DIR) : undefined;

    if (config.agent.mode === 'serve') return serve(runtime, stateDir, callbackHint, scaffoldDir);

    // ---- Demo 1: suspend on approval, resume from a fresh runtime -----------------------
    const lateBound: { workflows?: DurableWorkflowRuntime } = {};
    const children: ChildWorkflowStarter = { startChild: (...args) => lateBound.workflows!.startChild(...args) };
    const activities = createDemoActivities({ logger: runtime.logger, notifier: runtime.notifier, callbackHint, scaffoldDir, children, humanRequiredFrom: config.hitl.humanRequiredFrom });
    const build = () => {
        const workflows = new DurableWorkflowRuntime({ store: new FileStateStore(stateDir), activities, logger: runtime.logger, events: runtime.events, requireVerifiedApprovals: config.mode === 'live' });
        for (const definition of WORKFLOWS) workflows.register(definition);
        lateBound.workflows = workflows;
        return workflows;
    };

    const first = build();
    const suspended = await first.start('Provision_Sovereign_Ledger', demoIntent);
    runtime.logger.info(`[Demo] Workflow ${suspended.workflowId} is ${suspended.status}; state file: ${new FileStateStore(stateDir).pathFor(suspended.workflowId)}`);
    if (suspended.status !== 'SUSPENDED' || suspended.awaiting?.type !== 'approval') {
        return { outcome: 'FAILED', notes: [`unexpected status ${suspended.status}`] };
    }

    runtime.logger.info('[Demo] Simulating a process restart: discarding the runtime and hydrating the workflow from disk...');
    const second = build();
    const decision = await runtime.hitl.requestHumanApproval(suspended.awaiting.context, suspended.awaiting.riskLevel, { workflowId: suspended.workflowId });
    const resumed = await second.signal(suspended.workflowId, { type: 'approval', decision: { ...decision, requestId: suspended.awaiting.requestId } });
    const notes = [`${resumed.workflowId}: ${resumed.status} after ${resumed.history.length} history entries`];

    // ---- Demo 2: estate fan-out into per-domain child workflows ----------------------------
    runtime.logger.info('[Demo] Developing the estate: one child workflow per bounded context, each with its own CAB gate...');
    const estate = await second.start('Develop_Estate', demoEstateIntent);
    await second.idle();
    for (const child of await second.list()) {
        if (child.parent?.workflowId !== estate.workflowId || child.status !== 'SUSPENDED' || child.awaiting?.type !== 'approval') continue;
        const childDecision = await runtime.hitl.requestHumanApproval(child.awaiting.context, child.awaiting.riskLevel, { workflowId: child.workflowId });
        await second.signal(child.workflowId, { type: 'approval', decision: { ...childDecision, requestId: child.awaiting.requestId } });
    }
    await second.idle();
    const developed = await second.get(estate.workflowId);
    const summary = developed?.outputs.summariseServices as { completed: number; halted: number; failed: number } | undefined;
    notes.push(`${estate.workflowId}: ${developed?.status}${summary ? ` (${summary.completed} scaffold(s) published, ${summary.halted} halted, ${summary.failed} failed)` : ''}`);

    return { outcome: resumed.status === 'COMPLETED' && developed?.status === 'COMPLETED' ? 'SUCCESS' : 'HALTED', notes };
});

async function serve(runtime: Runtime, stateDir: string, callbackHint: string, scaffoldDir?: string) {
    const config = runtime.config;
    const lateBound: { workflows?: DurableWorkflowRuntime } = {};
    const children: ChildWorkflowStarter = { startChild: (...args) => lateBound.workflows!.startChild(...args) };
    const git = gitOptions(runtime);
    const executor = buildExecutor(runtime, callbackHint, children, scaffoldDir, git);
    const workflows = new DurableWorkflowRuntime({
        store: new FileStateStore(stateDir),
        activities: executor,
        logger: runtime.logger,
        events: runtime.events,
        requireVerifiedApprovals: config.mode === 'live',
        // Workers restart, pods move: a step that fails on transport is retried before the workflow is failed.
        defaultRetry: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5_000, backoffFactor: 2 }
    });
    for (const definition of WORKFLOWS) workflows.register(definition);
    lateBound.workflows = workflows;

    const missing = workflows.missingActivities();
    if (missing.length > 0) {
        runtime.logger.warn(`[Orchestrator] No worker serves: ${missing.join(', ')}. Configure AGENT_ENDPOINTS; workflows reaching these steps will FAIL.`);
    }

    const server = createOrchestratorServer({
        logger: runtime.logger,
        runtime: workflows,
        auth: new ServiceAuth({ token: runtime.serviceToken }),
        describe: () => ({
            ...runtime.describe(),
            stateStore: stateDir,
            scaffoldDir: scaffoldDir ?? 'not written',
            gitProvider: git.git?.name ?? 'simulated-git',
            gitRepository: git.gitTarget?.repository ?? 'redbank/<service>',
            version: ORCHESTRATOR_VERSION
        })
    });
    const port = await listen(server, config.orchestrator.port);
    runtime.logger.info(`[Orchestrator] API listening on port ${port} (state ${stateDir}); activities: ${executor.describe().join('; ')}`);

    await waitForSignal();
    runtime.logger.info('[Orchestrator] Stopping: waiting for in-flight workflow steps to persist...');
    await closeServer(server);
    await workflows.idle();
    return { outcome: 'SUCCESS' as const, notes: [`served on port ${port}`] };
}

/** Local activities first, then the configured agent workers; scripted stand-ins fill the gaps in mock mode. */
function buildExecutor(runtime: Runtime, callbackHint: string, children: ChildWorkflowStarter, scaffoldDir: string | undefined, git: GitOptions): ActivityExecutor {
    const config = runtime.config;
    const local = new LocalActivityExecutor(createLocalActivities({ logger: runtime.logger, notifier: runtime.notifier, callbackHint, children, scaffoldDir, humanRequiredFrom: config.hitl.humanRequiredFrom, ...git }));
    const executors: ActivityExecutor[] = [local];

    const endpoints = config.services.agentEndpoints;
    if (Object.keys(endpoints).length > 0) {
        executors.push(
            new HttpActivityInvoker({
                endpoints,
                serviceToken: runtime.serviceToken,
                serviceName: config.agentId,
                timeoutMs: config.services.activityTimeoutMs,
                logger: runtime.logger
            })
        );
    }
    if (config.mode === 'mock' && Object.keys(endpoints).length === 0) {
        // No workers at all: fall back to scripted stand-ins so the orchestrator can be tried alone.
        // A partial AGENT_ENDPOINTS is never patched over: the missing namespaces show in /healthz.
        const demo = createDemoActivities({ logger: runtime.logger, notifier: runtime.notifier, callbackHint, children, scaffoldDir, humanRequiredFrom: config.hitl.humanRequiredFrom });
        const standIns = Object.fromEntries(Object.entries(demo).filter(([name]) => !local.has(name)));
        runtime.logger.warn('[Orchestrator] AGENT_ENDPOINTS not set: agent activities run on scripted stand-ins (mock mode).');
        executors.push(new LocalActivityExecutor(standIns));
    }
    return new CompositeActivityExecutor(executors);
}

interface GitOptions {
    git?: GitProvider;
    gitTarget?: { repository?: string; baseBranch: string; pathPrefix: string };
}

/** GitHub in live mode when `GIT_PROVIDER=github`; the simulated provider otherwise (a copy of each scaffold still lands in GENERATED_DIR). */
function gitOptions(runtime: Runtime): GitOptions {
    const git = runtime.config.integrations.git;
    const gitTarget = { repository: git.repository, baseBranch: git.baseBranch, pathPrefix: git.pathPrefix };
    if (git.provider === 'github' && git.token && runtime.config.mode === 'live') {
        runtime.logger.info(`[Orchestrator] Scaffolds are published as pull requests on ${git.repository} (${git.apiUrl}) under ${git.pathPrefix}/`);
        return { git: new GitHubGitProvider({ apiUrl: git.apiUrl, token: git.token, fetchImpl: runtime.fetchImpl, logger: runtime.logger }), gitTarget };
    }
    if (git.provider === 'github') runtime.logger.warn('[Orchestrator] GIT_PROVIDER=github is honoured in live mode only; scaffolds are simulated in mock mode.');
    return { gitTarget };
}
