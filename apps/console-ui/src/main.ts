import type { Server } from 'node:http';
import { bootstrapAgent, closeServer, ConfigError, createJsonServer, HttpError, JsonRouter, listen, waitForSignal, type ApprovalDecision, type Logger } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import type { ServiceTarget } from './metrics';
import { ConsoleOrchestratorClient } from './orchestrator';
import { createConsoleServer } from './server';

export const CONSOLE_VERSION = '2.4.0';

/**
 * Console entry point.
 *
 *   AGENT_MODE=serve (and live mode): serves the console on CONSOLE_PORT for the people who decide —
 *                    the HITL queue and the observation dashboard — in front of ORCHESTRATOR_URL and the
 *                    fleet's /metrics (GATEWAY_URL, AGENT_ENDPOINTS). Requires ORCHESTRATOR_URL.
 *   AGENT_MODE=demo  (default, mock only): starts a scripted orchestrator holding one workflow that waits
 *                    on a domain assignment, serves the console on an ephemeral port in front of it, takes
 *                    the decision through the console's own API and exits — the smoke test CI runs.
 */
bootstrapAgent({ agentId: 'console-ui', redactor: Sanitizer.maskPii }, async (runtime) => {
    const config = runtime.config;
    const serve = config.mode === 'live' || config.agent.mode === 'serve';
    if (serve && !config.services.orchestratorUrl) throw new ConfigError('ORCHESTRATOR_URL is required to serve the console: the HITL queue is the orchestrator\'s.');
    const scripted = serve ? undefined : await startScriptedOrchestrator(runtime.logger, runtime.serviceToken);
    const orchestratorUrl = config.services.orchestratorUrl ?? scripted!.url;

    const targets: ServiceTarget[] = [
        { name: 'orchestrator', baseUrl: orchestratorUrl },
        ...(config.console.gatewayUrl ? [{ name: 'gateway', baseUrl: config.console.gatewayUrl }] : []),
        ...Object.entries(config.services.agentEndpoints).map(([name, baseUrl]) => ({ name, baseUrl }))
    ];
    const server = createConsoleServer({
        logger: runtime.logger,
        orchestrator: new ConsoleOrchestratorClient({ baseUrl: orchestratorUrl, serviceToken: runtime.serviceToken, serviceName: config.agentId, logger: runtime.logger, fetchImpl: runtime.fetchImpl }),
        targets,
        identity: { userHeader: config.console.userHeader, trustProxyAuth: config.console.trustProxyAuth, emailHeader: 'x-forwarded-email', developmentUser: 'dev.user' },
        mode: config.mode,
        version: CONSOLE_VERSION,
        scrape: { fetchImpl: runtime.fetchImpl, timeoutMs: 3_000 },
        describe: () => ({ orchestrator: orchestratorUrl, ...runtime.describe() })
    });
    const port = await listen(server, serve ? config.console.port : 0);
    runtime.logger.info(`[Console] Listening on port ${port} (${config.mode} mode, orchestrator ${orchestratorUrl}, ${targets.length} observed service(s), SSO header ${config.console.userHeader}${config.console.trustProxyAuth ? ' trusted' : ' untrusted: decisions unverified'})`);
    if (!config.console.trustProxyAuth && config.mode === 'live') {
        runtime.logger.warn('[Console] CONSOLE_TRUST_PROXY_AUTH is off in live mode: console decisions are recorded as unverified and the orchestrator will treat them as denials. Put the console behind an identity-aware proxy and set CONSOLE_TRUST_PROXY_AUTH=true.');
    }

    if (serve) {
        await waitForSignal();
        await closeServer(server);
        return { outcome: 'SUCCESS', notes: [`served on port ${port}`] };
    }

    // ---- Self-demo: one decision, end to end, through the console's own API -------------------
    const base = `http://127.0.0.1:${port}`;
    const notes: string[] = [];
    const headers = { 'x-forwarded-user': 'cab.chair@redbank.ae' };
    const session = (await (await fetch(`${base}/api/session`, { headers })).json()) as { user: { id: string; verified: boolean }; notice?: string };
    notes.push(`session: ${session.user.id} (${session.user.verified ? 'verified' : 'unverified'})`);
    const queue = (await (await fetch(`${base}/api/approvals`, { headers })).json()) as { pending: Array<{ requestId: string; kind: string; subject: string; detail: { unmapped?: string[] } }> };
    notes.push(`approvals: ${queue.pending.length} pending (${queue.pending.map((entry) => `${entry.kind} for ${entry.subject}`).join(', ')})`);
    const pending = queue.pending[0];
    if (!pending || pending.kind !== 'domain-assignment') throw new Error('demo: expected the scripted domain assignment in the queue');
    const decision = await fetch(`${base}/api/approvals/${pending.requestId}/decision`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'x-requested-with': 'console' },
        body: JSON.stringify({ approved: true, comment: 'Agreed in the CAB rehearsal.', assignments: (pending.detail.unmapped ?? []).map((context, index) => ({ context, domain: index === 0 ? 'ledger' : 'open-finance' })) })
    });
    const decided = (await decision.json()) as { status?: string; error?: string };
    notes.push(`decision: HTTP ${decision.status} → workflow ${decided.status ?? decided.error}; orchestrator received "${scripted!.received()?.comment?.split('\n')[0] ?? 'nothing'}" from ${scripted!.received()?.approver ?? '?'} (${scripted!.received()?.evidence.type ?? '?'})`);
    if (decision.status !== 200 || !scripted!.received()) throw new Error('demo: the decision did not reach the orchestrator');
    const observation = (await (await fetch(`${base}/api/observation`)).json()) as { services: Array<{ name: string; up: boolean }> };
    notes.push(`observation: ${observation.services.filter((service) => service.up).length}/${observation.services.length} service(s) up`);
    const workflows = (await (await fetch(`${base}/api/workflows/${encodeURIComponent('demo-estate')}`)).json()) as { timeline: Array<{ step: string; outcome: string }> };
    notes.push(`workflow timeline: ${workflows.timeline.map((row) => `${row.step}=${row.outcome}`).join(', ')}`);
    const page = await fetch(`${base}/`);
    notes.push(`console page: HTTP ${page.status} ${page.headers.get('content-type') ?? ''}`.trim());
    for (const note of notes) runtime.logger.info(`[Demo] ${note}`);
    await closeServer(server);
    await closeServer(scripted!.server);
    return { outcome: 'SUCCESS', notes };
});

/**
 * A scripted stand-in for the orchestrator API (mock demo only): one estate workflow suspended on a
 * domain assignment. It checks the service token the console must send and records the decision.
 */
async function startScriptedOrchestrator(logger: Logger, serviceToken: string): Promise<{ url: string; server: Server; received: () => ApprovalDecision | undefined }> {
    const requestId = 'demo-req-0001';
    const at = (offset: number) => new Date(Date.UTC(2026, 8, 29, 8, 0, offset)).toISOString();
    const state = {
        workflowId: 'demo-estate',
        workflow: 'Develop_Estate',
        version: 2,
        status: 'SUSPENDED',
        currentStep: 1,
        input: { estate: 'Retail Core (AE)', requestedBy: 'lead.architect' },
        awaiting: {
            type: 'approval',
            requestId,
            context: 'Domain assignment: 2 bounded context(s) of "Retail Core (AE)" have no owning domain: "Batch Jobs", "Mobile Channel".',
            riskLevel: 'HIGH',
            agentId: 'temporal-orchestrator',
            requestedAt: at(2),
            metadata: { workflowId: 'demo-estate', subject: 'Retail Core (AE)', kind: 'domain-assignment', unmapped: ['Batch Jobs', 'Mobile Channel'], domains: ['accounts', 'cards', 'payments', 'lending', 'customer', 'ledger', 'open-finance'] }
        },
        outputs: { proposeTopology: { boundedContexts: [{ name: 'Card Issuing', domain: 'cards' }, { name: 'Batch Jobs' }, { name: 'Mobile Channel' }] } },
        history: [
            { at: at(0), event: 'started' },
            { at: at(0), step: 'proposeTopology', event: 'step-started' },
            { at: at(1), step: 'proposeTopology', event: 'step-completed' },
            { at: at(1), step: 'assignDomains', event: 'step-started' },
            { at: at(2), step: 'assignDomains', event: 'suspended', detail: `approval:${requestId}` }
        ],
        createdAt: at(0),
        updatedAt: at(2)
    };
    let received: ApprovalDecision | undefined;
    const router = new JsonRouter();
    const authenticated = (ctx: { headers: Record<string, string | string[] | undefined> }) => {
        if (ctx.headers.authorization !== `Bearer ${serviceToken}`) throw new HttpError(401, 'UNAUTHENTICATED', 'The console must send the internal service token.');
    };
    router.get('/healthz', async () => ({ status: 200, body: { status: 'ok', mode: 'mock', version: CONSOLE_VERSION, scripted: 'true' } }));
    router.get('/v1/workflows', async (ctx) => {
        authenticated(ctx);
        const { outputs: _outputs, history: _history, input: _input, ...summary } = state;
        return { status: 200, body: { workflows: [{ ...summary, steps: 4 }] } };
    });
    router.get('/v1/workflows/:id', async (ctx) => {
        authenticated(ctx);
        if (ctx.params.id !== state.workflowId) throw new HttpError(404, 'WORKFLOW_NOT_FOUND');
        return { status: 200, body: { workflowId: state.workflowId, summary: {}, state } };
    });
    router.post('/v1/approvals/:id', async (ctx) => {
        authenticated(ctx);
        if (ctx.params.id !== requestId || received) throw new HttpError(received ? 409 : 404, received ? 'WORKFLOW_CONFLICT' : 'UNKNOWN_APPROVAL');
        const body = (await ctx.readJson()) as { decision: ApprovalDecision };
        received = body.decision;
        state.status = 'RUNNING';
        state.awaiting = undefined as unknown as typeof state.awaiting;
        state.history.push({ at: new Date().toISOString(), step: 'assignDomains', event: 'resumed', detail: `approval:${body.decision.approved ? 'approved' : 'denied'}` });
        return { status: 200, body: { workflowId: state.workflowId, requestId, status: state.status } };
    });
    const server = createJsonServer({ router, logger, name: 'orchestrator', metrics: null });
    const port = await listen(server, 0, '127.0.0.1');
    return { url: `http://127.0.0.1:${port}`, server, received: () => received };
}
