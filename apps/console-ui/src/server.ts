import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import type { HttpRequestContext, Logger } from '@redbank/shared-core';
import { createJsonServer, HttpError, JsonRouter, metrics, RemoteCallError } from '@redbank/shared-core';
import { assignmentComment, decisionsOf, toPendingApproval, type PendingApproval } from './approvals';
import { resolveUser, type ConsoleUser, type IdentityOptions } from './identity';
import { observe, type ScrapeOptions, type ServiceTarget } from './metrics';
import type { ConsoleOrchestratorClient } from './orchestrator';

const decisions = metrics.counter('console_decisions_total', 'Human decisions taken in the console', ['kind', 'outcome']);

export interface ConsoleServerDeps {
    logger: Logger;
    orchestrator: ConsoleOrchestratorClient;
    /** Services whose /healthz and /metrics the observation view shows. */
    targets: ServiceTarget[];
    identity: IdentityOptions;
    /** `mock` or `live`; shown in the banner so nobody mistakes a rehearsal for production. */
    mode: string;
    version: string;
    /** Directory of the static console (index.html, app.js, styles.css). */
    publicDir?: string;
    scrape?: ScrapeOptions;
    describe?: () => Record<string, string>;
    now?: () => Date;
}

const DecideSchema = z.object({
    approved: z.boolean(),
    comment: z.string().max(2_000).optional(),
    /** Domain assignment: `<context>=<domain>` pairs are composed into the comment the workflow parses. */
    assignments: z.array(z.object({ context: z.string().min(1).max(200), domain: z.string().min(1).max(60) })).max(50).optional()
});

/**
 * The console backend (a "backend for frontend"):
 *
 *   GET  /healthz                         liveness + configuration summary
 *   GET  /api/session                     who the console thinks you are, and whether decisions count as verified
 *   GET  /api/approvals                   the HITL queue: every workflow suspended on an approval, with detail
 *   POST /api/approvals/:id/decision      approve or deny as the signed-in user (evidence `console-sso`)
 *   GET  /api/decisions                   decisions already taken (from the workflows' approval outputs)
 *   GET  /api/workflows[/:id]             workflow explorer: summaries, or one full state with history
 *   POST /api/workflows/:id/recover       re-run the in-flight step of a RUNNING workflow
 *   GET  /api/observation                 one scrape of every service's /healthz and /metrics, summarised
 *   GET  /                                the static console
 *
 * Browser requests carry no service token: this process holds it. State-changing
 * routes require the `x-requested-with: console` header (a same-origin fetch sets it; a
 * cross-site form cannot), and the user identity comes from the ingress header only.
 */
export function createConsoleServer(deps: ConsoleServerDeps): Server {
    const router = new JsonRouter();
    const now = () => (deps.now?.() ?? new Date()).toISOString();

    const user = (ctx: HttpRequestContext): ConsoleUser => {
        const resolved = resolveUser(ctx.headers, deps.identity);
        if (!resolved) throw new HttpError(401, 'NOT_SIGNED_IN', `The ingress must set ${deps.identity.userHeader} for the console.`);
        return resolved;
    };
    const sameOrigin = (ctx: HttpRequestContext) => {
        if (ctx.headers['x-requested-with'] !== 'console') throw new HttpError(403, 'FORBIDDEN', 'State-changing requests need the x-requested-with: console header.');
    };
    /** Orchestrator outages surface as 502 with the cause, never as an anonymous 500. */
    const upstream = async <T>(call: () => Promise<T>): Promise<T> => {
        try {
            return await call();
        } catch (error) {
            if (error instanceof RemoteCallError && (error.status === undefined || error.status >= 500 || error.status === 429)) {
                throw new HttpError(502, 'ORCHESTRATOR_UNAVAILABLE', `The orchestrator is not answering: ${error.message}`);
            }
            throw error;
        }
    };

    router.get('/healthz', async () => ({ status: 200, body: { status: 'ok', mode: deps.mode, version: deps.version, targets: deps.targets.map((target) => target.name), trustProxyAuth: String(deps.identity.trustProxyAuth), ...(deps.describe?.() ?? {}) } }));

    router.get('/api/session', async (ctx) => {
        const resolved = resolveUser(ctx.headers, deps.identity);
        return {
            status: 200,
            body: {
                user: resolved ?? null,
                mode: deps.mode,
                version: deps.version,
                decisionsVerified: Boolean(resolved?.verified),
                notice: resolved?.verified
                    ? undefined
                    : deps.mode === 'live'
                      ? 'Decisions from this console are unverified (CONSOLE_TRUST_PROXY_AUTH is off): the orchestrator will record them as denials in live mode.'
                      : 'Mock mode: decisions are labelled unverified and accepted for rehearsal.'
            }
        };
    });

    router.get('/api/approvals', async () => {
        const states = await upstream(() => deps.orchestrator.states());
        const pending = states.map(toPendingApproval).filter((entry): entry is PendingApproval => entry !== undefined).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
        return { status: 200, body: { pending, count: pending.length, takenAt: now() } };
    });

    router.get('/api/decisions', async () => {
        const states = await upstream(() => deps.orchestrator.states());
        return { status: 200, body: { decisions: decisionsOf(states).slice(0, 200) } };
    });

    router.post('/api/approvals/:id/decision', async (ctx) => {
        sameOrigin(ctx);
        const who = user(ctx);
        const body = await ctx.readJson(DecideSchema);
        const requestId = ctx.params.id;
        const comment = body.assignments?.length ? assignmentComment(body.assignments, body.comment) : body.comment?.trim() || undefined;
        const decision = {
            requestId,
            approved: body.approved,
            approver: `console:${who.id}`,
            decidedAt: now(),
            comment,
            evidence: { type: 'console-sso' as const, verified: who.verified }
        };
        try {
            const result = await upstream(() => deps.orchestrator.decide(decision));
            decisions.inc({ kind: body.assignments?.length ? 'domain-assignment' : 'approval', outcome: body.approved ? 'approved' : 'denied' });
            deps.logger.info(`[Console] ${who.id} ${body.approved ? 'APPROVED' : 'DENIED'} ${requestId} → workflow ${result.workflowId} (${result.status}); evidence ${decision.evidence.type} ${who.verified ? 'verified' : 'unverified'}`, { requestId: ctx.requestId });
            return { status: 200, body: { ...result, decision } };
        } catch (error) {
            if (error instanceof RemoteCallError && error.status === 404) throw new HttpError(404, 'UNKNOWN_APPROVAL', `No workflow is waiting for approval ${requestId} (already decided?).`);
            if (error instanceof RemoteCallError && error.status === 409) throw new HttpError(409, 'ALREADY_DECIDED', error.detail ?? 'The approval was already decided.');
            throw error;
        }
    });

    router.get('/api/workflows', async () => {
        const workflows = await upstream(() => deps.orchestrator.list());
        const byStatus: Record<string, number> = {};
        for (const workflow of workflows) byStatus[workflow.status] = (byStatus[workflow.status] ?? 0) + 1;
        return { status: 200, body: { workflows: workflows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), byStatus } };
    });

    router.get('/api/workflows/:id', async (ctx) => {
        const state = await upstream(() => deps.orchestrator.get(ctx.params.id));
        if (!state) throw new HttpError(404, 'WORKFLOW_NOT_FOUND');
        return { status: 200, body: { state, timeline: timelineOf(state.history) } };
    });

    router.post('/api/workflows/:id/recover', async (ctx) => {
        sameOrigin(ctx);
        const who = user(ctx);
        try {
            const result = await upstream(() => deps.orchestrator.recover(ctx.params.id));
            deps.logger.warn(`[Console] ${who.id} recovered workflow ${ctx.params.id} (${result.status})`, { requestId: ctx.requestId });
            return { status: 200, body: result };
        } catch (error) {
            if (error instanceof RemoteCallError && error.status === 404) throw new HttpError(404, 'WORKFLOW_NOT_FOUND');
            if (error instanceof RemoteCallError && error.status === 409) throw new HttpError(409, 'NOT_RECOVERABLE', error.detail ?? 'Only RUNNING workflows can be recovered.');
            throw error;
        }
    });

    router.get('/api/observation', async () => ({ status: 200, body: await observe(deps.targets, { ...deps.scrape, logger: deps.logger, now: deps.now }) }));

    const publicDir = deps.publicDir ?? resolvePublicDir();
    return createJsonServer({
        router,
        logger: deps.logger,
        name: 'console',
        maxBodyBytes: 200_000,
        static: publicDir ? { dir: publicDir, spaFallback: true } : undefined
    });
}

export interface TimelineRow {
    step: string;
    startedAt: string;
    endedAt?: string;
    /** running | suspended | completed | halted | failed */
    outcome: string;
    durationMs?: number;
    retries: number;
    /** Wall-clock time the step spent suspended on a human or on children (ms). */
    waitedMs: number;
    detail?: string;
}

/**
 * Step timeline from the history: one row per step with its start, end, outcome, duration,
 * retries and the time it spent waiting. `halted`/`failed` are workflow-level events (no step)
 * and close whichever step was in flight.
 */
export function timelineOf(history: Array<{ at: string; event: string; step?: string; detail?: string }>): TimelineRow[] {
    const rows: TimelineRow[] = [];
    const open = new Map<string, TimelineRow>();
    const suspendedAt = new Map<string, number>();
    const millis = (at: string) => new Date(at).getTime();
    const close = (row: TimelineRow, at: string, outcome: string, detail?: string) => {
        row.outcome = outcome;
        row.endedAt = at;
        row.durationMs = Math.max(0, millis(at) - millis(row.startedAt));
        row.detail = detail ?? row.detail;
        open.delete(row.step);
        suspendedAt.delete(row.step);
    };
    for (const entry of history) {
        if (!entry.step) {
            if (entry.event === 'halted' || entry.event === 'failed') for (const row of Array.from(open.values())) close(row, entry.at, entry.event, entry.detail);
            continue;
        }
        let row = open.get(entry.step);
        if (!row) {
            row = { step: entry.step, startedAt: entry.at, outcome: 'running', retries: 0, waitedMs: 0 };
            open.set(entry.step, row);
            rows.push(row);
            if (entry.event === 'step-started') continue;
        }
        switch (entry.event) {
            case 'step-started':
                break;
            case 'step-retried':
                row.retries += 1;
                row.detail = entry.detail ?? row.detail;
                break;
            case 'suspended':
                row.outcome = 'suspended';
                row.detail = entry.detail ?? row.detail;
                suspendedAt.set(entry.step, millis(entry.at));
                break;
            case 'resumed': {
                const since = suspendedAt.get(entry.step);
                if (since !== undefined) row.waitedMs += Math.max(0, millis(entry.at) - since);
                suspendedAt.delete(entry.step);
                row.outcome = 'running';
                row.detail = entry.detail ?? row.detail;
                break;
            }
            case 'step-completed':
                close(row, entry.at, 'completed', entry.detail);
                break;
            default:
                close(row, entry.at, entry.event.replace(/^step-/, ''), entry.detail);
        }
    }
    return rows;
}

/** `dist/public` in an image (copied at build), `../public` next to the sources otherwise. */
export function resolvePublicDir(): string | undefined {
    for (const candidate of [join(__dirname, 'public'), join(__dirname, '..', 'public')]) {
        if (existsSync(join(candidate, 'index.html'))) return candidate;
    }
    return undefined;
}
