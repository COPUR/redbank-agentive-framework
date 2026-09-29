import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Activity, ApprovalDecision, ApprovalNotifier, ApprovalRequest, DomainId, FileMapEntry, GitProvider, IntentAttachment, Logger, RiskLevel } from '@redbank/shared-core';
import { completed, DOMAIN_IDS, halted, isDomainId, isImageAttachment, riskRank, SimulatedGitProvider, suspended, writeFileMap } from '@redbank/shared-core';
import type { ChildWorkflowStarter } from '../runtime';
import type { ChildOutcome } from '../workflow';

/**
 * Activities the orchestrator executes itself (no agent involved):
 *
 *   hitl.requestApproval      generic human gate: suspends the workflow until a decision arrives
 *   hitl.requestCabApproval   the Build-vs-Buy CAB gate (composes the context, then the generic gate)
 *   hitl.reviewGrounding      a design that uses terms outside the requirement and the domain language waits
 *                             for a human: approve = the terms enter the language, deny = the design is rejected
 *   gitops.deploy             GitOps promotion of generated schemas (simulated unless a deployer is injected)
 *   gitops.publishScaffold    opens a pull request with a generated microservice scaffold (GitHub in live mode;
 *                             simulated otherwise, optionally writing the files to GENERATED_DIR)
 *   fleet.assignDomains       bounded contexts without an owning domain are put to a human (approve with
 *                             `<context>=<domain>` pairs in the comment); grounded topologies pass through
 *   fleet.developServices     fans a topology out to the domain agents as child workflows and waits for them
 *   fleet.summariseServices   condenses the children's outcomes
 */
export interface LocalActivityDeps {
    logger: Logger;
    /** Tells humans a decision is needed (Slack, log, …). */
    notifier: ApprovalNotifier;
    /** Where the decision is delivered, for the notification. */
    callbackHint?: string;
    /** Risk level from which a human is required (default HIGH; lower levels are approved by policy). */
    humanRequiredFrom?: RiskLevel;
    idGenerator?: () => string;
    now?: () => Date;
    /** GitOps promotion; defaults to a logged simulation. */
    deploy?: (input: { estate: string; topology: TopologyOutcome }) => Promise<Record<string, unknown>>;
    /** Directory a copy of every published scaffold is written to (`GENERATED_DIR`, `<dir>/<service>/…`), whatever the provider; unset = no copy. */
    scaffoldDir?: string;
    /** Source-control provider for `gitops.publishScaffold`; defaults to the simulated one. */
    git?: GitProvider;
    /** Repository (`owner/name`), base branch and path prefix the scaffolds are published under. */
    gitTarget?: { repository?: string; baseBranch: string; pathPrefix: string };
    /** Starts child workflows (the durable runtime itself); required by `fleet.*`. */
    children?: ChildWorkflowStarter;
    /** Workflow used for each bounded context by `fleet.developServices`. */
    domainWorkflow?: string;
}

/** Output of `agent4.assess` as consumed by the CAB gate. */
export interface BuildVsBuyOutcome {
    initiative: string;
    matrix: { decision: 'BUILD_CUSTOM' | 'BUY_SAAS'; buildScore: number; buyScore: number; margin: number };
    riskLevel: RiskLevel;
    assessment?: { estimatedBuildCostUsd?: number };
}

/** Output of `agent2.proposeTopology` as consumed by the design scan, the deployment and the fleet fan-out. */
export interface TopologyOutcome {
    estate: string;
    boundedContexts: Array<{ name: string; databases: string[]; isCde: boolean; migrationPattern: string; domain?: string }>;
    ddl: Record<string, string>;
    estimatedMonthlyCostUsd?: number;
    rationale?: string;
}

/** The image attachments of an intent, in the shape Agent 2's `diagrams` input expects; `undefined` when there are none. */
export function imageAttachmentsOf(attachments: IntentAttachment[] | undefined): Array<{ name: string; mimeType: string; data: string; description?: string }> | undefined {
    const images = (attachments ?? []).filter(isImageAttachment).map(({ name, mimeType, data, description }) => ({ name, mimeType, data, description }));
    return images.length > 0 ? images : undefined;
}

export interface ApprovalGateInput {
    subject: string;
    riskLevel: RiskLevel;
    context: string;
    metadata?: Record<string, unknown>;
}

/** Input of `hitl.reviewGrounding`: what `<domain>.designService` reported. */
export interface GroundingReviewInput {
    serviceName: string;
    domain: string;
    boundedContext: string;
    ungroundedTerms: string[];
    issues?: Array<{ path: string; message: string; term?: string }>;
    requestedBy?: string;
}

export function createLocalActivities(deps: LocalActivityDeps): Record<string, Activity> {
    const humanFrom = deps.humanRequiredFrom ?? 'HIGH';
    const now = () => (deps.now?.() ?? new Date()).toISOString();
    const simulatedGit = new SimulatedGitProvider({ logger: deps.logger });

    const requestApproval: Activity = async (ctx) => {
        const gate = ctx.input as ApprovalGateInput;
        const requestId = deps.idGenerator?.() ?? randomUUID();
        if (riskRank(gate.riskLevel) < riskRank(humanFrom)) {
            deps.logger.info(`[Activity] HITL: ${gate.riskLevel} risk approved by policy for ${gate.subject} (workflow ${ctx.workflowId}); no human intervention required.`);
            return completed({
                approval: { requestId, approved: true, approver: 'policy:temporal-orchestrator', decidedAt: now(), comment: `Risk ${gate.riskLevel} is below ${humanFrom}.`, evidence: { type: 'policy', verified: false } }
            });
        }
        const request: ApprovalRequest = {
            requestId,
            agentId: 'temporal-orchestrator',
            context: gate.context,
            riskLevel: gate.riskLevel,
            requestedAt: now(),
            metadata: { workflowId: ctx.workflowId, subject: gate.subject, ...(gate.metadata ?? {}) }
        };
        deps.logger.warn(`[Activity] HITL: dispatching approval request ${request.requestId} (${request.riskLevel}) for ${gate.subject} via '${deps.notifier.name}'...`);
        await deps.notifier.notify(request, { callbackHint: deps.callbackHint });
        return suspended({ type: 'approval', requestId: request.requestId, context: request.context, riskLevel: request.riskLevel, agentId: request.agentId, requestedAt: request.requestedAt, metadata: { kind: 'approval-gate', ...request.metadata } });
    };

    return {
        'hitl.requestApproval': requestApproval,

        'hitl.reviewGrounding': async (ctx) => {
            const review = ctx.input as GroundingReviewInput;
            const terms = Array.from(new Set(review.ungroundedTerms ?? []));
            if (terms.length === 0) return completed({ reviewed: false, acceptedTerms: [] });
            // Vocabulary is never accepted by policy: a human decides, whatever the risk threshold.
            const requestId = deps.idGenerator?.() ?? randomUUID();
            const request: ApprovalRequest = {
                requestId,
                agentId: 'temporal-orchestrator',
                context:
                    `Design review: '${review.serviceName}' (${review.domain}, bounded context "${review.boundedContext}") uses ${terms.length} term(s) that appear in neither the requirement nor the ${review.domain} ubiquitous language: ` +
                    `${terms.join(', ')}. Approve to accept them into the domain vocabulary and continue; deny to reject the design. Workflow ${ctx.workflowId}` +
                    (review.requestedBy ? `, requested by ${review.requestedBy}` : '') +
                    '.',
                riskLevel: 'HIGH',
                requestedAt: now(),
                metadata: { workflowId: ctx.workflowId, subject: review.serviceName, kind: 'grounding-review', ungroundedTerms: terms, issues: (review.issues ?? []).slice(0, 20) }
            };
            deps.logger.warn(`[Activity] HITL: design '${review.serviceName}' has ${terms.length} ungrounded term(s) (${terms.join(', ')}); asking a human via '${deps.notifier.name}' (request ${requestId})...`);
            await deps.notifier.notify(request, { callbackHint: deps.callbackHint });
            return suspended({ type: 'approval', requestId, context: request.context, riskLevel: 'HIGH', agentId: request.agentId, requestedAt: request.requestedAt, metadata: request.metadata });
        },

        'hitl.requestCabApproval': async (ctx) => {
            const { initiative, evaluation, debt } = ctx.input as { initiative: string; evaluation: BuildVsBuyOutcome; debt?: { debt?: { tdi?: number; techRadar?: string } } };
            const matrix = evaluation.matrix;
            if (matrix.decision === 'BUY_SAAS') {
                return halted(`matrix recommends BUY_SAAS for "${initiative}" (build ${matrix.buildScore.toFixed(2)} vs SaaS ${matrix.buyScore.toFixed(2)}); the initiative goes to procurement`);
            }
            const context =
                `CAB approval for a custom build of "${initiative}" (matrix ${matrix.buildScore.toFixed(2)} vs ${matrix.buyScore.toFixed(2)}` +
                (evaluation.assessment?.estimatedBuildCostUsd !== undefined ? `, est. $${evaluation.assessment.estimatedBuildCostUsd.toLocaleString('en-US')}` : '') +
                (debt?.debt?.tdi !== undefined ? `; current component TDI ${debt.debt.tdi} ${debt.debt.techRadar ?? ''}`.trimEnd() : '') +
                `) in workflow ${ctx.workflowId}`;
            return requestApproval({
                ...ctx,
                input: { subject: initiative, riskLevel: evaluation.riskLevel, context, metadata: { initiative, matrix: { build: matrix.buildScore, buy: matrix.buyScore } } } satisfies ApprovalGateInput
            });
        },

        'gitops.deploy': async (ctx) => {
            const { estate, topology } = ctx.input as { estate: string; topology: TopologyOutcome };
            if (deps.deploy) return completed(await deps.deploy({ estate, topology }));
            const schemas = Object.keys(topology.ddl);
            deps.logger.info(`[Activity] GitOps: promoting ${schemas.length} schema(s) for "${estate}" (simulated: argocd app sync sovereign-ledger)`);
            return completed({ schemas, gitops: 'argocd:app/sovereign-ledger synced (simulated)', promotedAt: now() });
        },

        'gitops.publishScaffold': async (ctx) => {
            const { serviceName, domain, fingerprint, files, manifest, riskLevel, boundedContext } = ctx.input as {
                serviceName: string;
                domain: string;
                fingerprint: string;
                files: FileMapEntry[];
                manifest: { files: Array<{ path: string; bytes: number }> };
                riskLevel?: string;
                boundedContext?: string;
            };
            if (!/^[a-z][a-z0-9-]*$/.test(serviceName)) return halted(`unsafe service name '${serviceName}'`);
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,63}$/.test(fingerprint)) return halted(`unsafe fingerprint '${fingerprint}'`);
            const target = deps.gitTarget ?? { baseBranch: 'main', pathPrefix: 'services' };
            const repository = target.repository ?? `redbank/${serviceName}`;
            const branch = `scaffold/${serviceName}/${fingerprint}`;
            const prefix = target.pathPrefix ? `${target.pathPrefix.replace(/\/+$/, '')}/${serviceName}/` : '';
            const git = deps.git ?? simulatedGit;
            const writtenTo = deps.scaffoldDir ? await writeFileMap(join(deps.scaffoldDir, serviceName), files) : undefined;
            const result = await git.openPullRequest({
                repository,
                baseBranch: target.baseBranch,
                branch,
                title: `Scaffold ${serviceName} (${domain})`,
                body:
                    `Generated by the ${domain} domain agent for bounded context "${boundedContext ?? serviceName}" in workflow ${ctx.workflowId}.\n\n` +
                    `Fingerprint ${fingerprint}; risk ${riskLevel ?? 'n/a'}; ${manifest.files.length} file(s). ` +
                    'The design was scanned by Agent 3 and approved by the CAB before this pull request was opened; see docs/COMPLIANCE.md and docs/BOUNDARIES.md in the scaffold.',
                commitMessage: `Scaffold ${serviceName} (${domain}) [${fingerprint}]`,
                files: files.map((file) => ({ path: `${prefix}${file.path}`, content: file.content }))
            });
            deps.logger.info(
                `[Activity] GitOps: ${result.simulated ? 'simulated ' : ''}pull request ${result.url} (${result.updated ? 'updated' : 'opened'}) for ${serviceName} with ${manifest.files.length} file(s)${writtenTo ? `; copy in ${writtenTo}` : ''}`
            );
            return completed({
                repository,
                branch,
                domain,
                files: manifest.files.length,
                bytes: manifest.files.reduce((total, file) => total + file.bytes, 0),
                pullRequest: result.simulated ? 'simulated' : result.url,
                pullRequestNumber: result.number,
                commitSha: result.commitSha,
                provider: result.provider,
                updated: result.updated,
                writtenTo,
                publishedAt: now()
            });
        },

        'fleet.assignDomains': async (ctx) => {
            const { topology, estate } = ctx.input as { topology: TopologyOutcome; estate: string };
            const unmapped = topology.boundedContexts.filter((context) => !context.domain).map((context) => context.name);
            if (unmapped.length === 0) return completed({ askedHuman: false, unmapped: [] });
            const requestId = deps.idGenerator?.() ?? randomUUID();
            const request: ApprovalRequest = {
                requestId,
                agentId: 'temporal-orchestrator',
                context:
                    `Domain assignment: ${unmapped.length} bounded context(s) of "${estate}" have no owning domain: ${unmapped.map((name) => `"${name}"`).join(', ')}. ` +
                    `Approve with "<context>=<domain>" pairs in the comment (domains: ${DOMAIN_IDS.join(', ')}) to assign them; approve without pairs or deny to develop only the mapped contexts. Workflow ${ctx.workflowId}.`,
                riskLevel: 'HIGH',
                requestedAt: now(),
                metadata: { workflowId: ctx.workflowId, subject: estate, kind: 'domain-assignment', unmapped, domains: [...DOMAIN_IDS] }
            };
            deps.logger.warn(`[Activity] Fleet: no domain for ${unmapped.join(', ')}; asking a human via '${deps.notifier.name}' (request ${requestId})...`);
            await deps.notifier.notify(request, { callbackHint: deps.callbackHint });
            return suspended({ type: 'approval', requestId, context: request.context, riskLevel: 'HIGH', agentId: request.agentId, requestedAt: request.requestedAt, metadata: request.metadata });
        },

        'fleet.developServices': async (ctx) => {
            if (!deps.children) throw new Error('fleet.developServices needs a child workflow starter');
            const { topology: proposed, requirements, estate, requestedBy } = ctx.input as { topology: TopologyOutcome; requirements: string; estate: string; requestedBy?: string };
            const assignment = (ctx.outputs.assignDomains as { approval?: ApprovalDecision } | undefined)?.approval;
            const assigned = assignment?.approved ? parseDomainAssignments(assignment.comment) : new Map<string, DomainId>();
            const topology: TopologyOutcome = { ...proposed, boundedContexts: proposed.boundedContexts.map((context) => (context.domain ? context : { ...context, domain: assigned.get(context.name.toLowerCase()) })) };
            if (assigned.size > 0) deps.logger.info(`[Activity] Fleet: human assignment applied: ${Array.from(assigned.entries()).map(([name, domain]) => `${name}→${domain}`).join(', ')}`);
            const workflow = deps.domainWorkflow ?? 'Develop_Domain_Microservice';
            const started: Array<{ workflowId: string; domain: string; boundedContext: string }> = [];
            const skipped: string[] = [];
            for (const context of topology.boundedContexts) {
                if (!context.domain) {
                    skipped.push(context.name);
                    continue;
                }
                const childId = `${ctx.workflowId}-${context.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
                const child = await deps.children.startChild(
                    workflow,
                    { domain: context.domain, boundedContext: { name: context.name, databases: context.databases, isCde: context.isCde, migrationPattern: context.migrationPattern }, requirements, estate, existingSchema: topology.ddl[context.name], requestedBy },
                    childId,
                    { workflowId: ctx.workflowId, step: ctx.step }
                );
                started.push({ workflowId: child.workflowId, domain: context.domain, boundedContext: context.name });
            }
            if (skipped.length > 0) deps.logger.warn(`[Activity] Fleet: no domain for ${skipped.join(', ')}; left out of this estate${assignment ? ` (decision by ${assignment.approver})` : ''}.`);
            if (started.length === 0) return halted(`no bounded context of "${estate}" could be mapped to a domain (${skipped.join(', ') || 'none proposed'})`);
            deps.logger.info(`[Activity] Fleet: ${started.length} domain workflow(s) started for "${estate}": ${started.map((child) => `${child.domain}→${child.workflowId}`).join(', ')}`);
            return suspended({ type: 'children', workflowIds: started.map((child) => child.workflowId), context: `${started.length} microservice(s) being developed for "${estate}"${skipped.length > 0 ? `; unmapped: ${skipped.join(', ')}` : ''}` });
        },

        'fleet.summariseServices': async (ctx) => {
            const { children } = (ctx.input ?? {}) as { children?: ChildOutcome[] };
            const outcomes = children ?? [];
            const services = outcomes.map((child) => ({
                workflowId: child.workflowId,
                status: child.status,
                service: (child.result as { repository?: string } | undefined)?.repository,
                branch: (child.result as { branch?: string } | undefined)?.branch,
                reason: child.haltReason ?? child.error
            }));
            const count = (status: ChildOutcome['status']) => outcomes.filter((child) => child.status === status).length;
            deps.logger.info(`[Activity] Fleet: ${count('COMPLETED')} scaffold(s) published, ${count('HALTED')} halted, ${count('FAILED')} failed`);
            return completed({ services, completed: count('COMPLETED'), halted: count('HALTED'), failed: count('FAILED') });
        }
    };
}

/** `Mobile Channel=open-finance; Batch Jobs=ledger` → assignments by lower-cased context name (unknown domains ignored). */
export function parseDomainAssignments(comment: string | undefined): Map<string, DomainId> {
    const assignments = new Map<string, DomainId>();
    for (const pair of (comment ?? '').split(/[;,\n]+/)) {
        const match = /^\s*(.+?)\s*=\s*([a-z-]+)\s*$/i.exec(pair);
        if (!match) continue;
        const domain = match[2].toLowerCase();
        if (isDomainId(domain)) assignments.set(match[1].toLowerCase(), domain);
    }
    return assignments;
}
