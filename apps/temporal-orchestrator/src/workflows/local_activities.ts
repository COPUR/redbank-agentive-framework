import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Activity, ApprovalNotifier, ApprovalRequest, FileMapEntry, Logger, RiskLevel } from '@redbank/shared-core';
import { completed, halted, riskRank, suspended, writeFileMap } from '@redbank/shared-core';
import type { ChildWorkflowStarter } from '../runtime';
import type { ChildOutcome } from '../workflow';

/**
 * Activities the orchestrator executes itself (no agent involved):
 *
 *   hitl.requestApproval      generic human gate: suspends the workflow until a decision arrives
 *   hitl.requestCabApproval   the Build-vs-Buy CAB gate (composes the context, then the generic gate)
 *   gitops.deploy             GitOps promotion of generated schemas (simulated unless a deployer is injected)
 *   gitops.publishScaffold    hands a generated microservice scaffold to source control (writes it when configured)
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
    /** Directory generated scaffolds are written to (`GENERATED_DIR`); when unset they are only recorded. */
    scaffoldDir?: string;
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

export interface ApprovalGateInput {
    subject: string;
    riskLevel: RiskLevel;
    context: string;
    metadata?: Record<string, unknown>;
}

export function createLocalActivities(deps: LocalActivityDeps): Record<string, Activity> {
    const humanFrom = deps.humanRequiredFrom ?? 'HIGH';
    const now = () => (deps.now?.() ?? new Date()).toISOString();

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
        return suspended({ type: 'approval', requestId: request.requestId, context: request.context, riskLevel: request.riskLevel });
    };

    return {
        'hitl.requestApproval': requestApproval,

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
            const { serviceName, domain, fingerprint, files, manifest } = ctx.input as {
                serviceName: string;
                domain: string;
                fingerprint: string;
                files: FileMapEntry[];
                manifest: { files: Array<{ path: string; bytes: number }> };
            };
            if (!/^[a-z][a-z0-9-]*$/.test(serviceName)) return halted(`unsafe service name '${serviceName}'`);
            const branch = `scaffold/${serviceName}/${fingerprint}`;
            let writtenTo: string | undefined;
            if (deps.scaffoldDir) {
                writtenTo = await writeFileMap(join(deps.scaffoldDir, serviceName), files);
                deps.logger.info(`[Activity] GitOps: scaffold for ${serviceName} written to ${writtenTo}`);
            }
            deps.logger.info(`[Activity] GitOps: opening pull request redbank/${serviceName} ${branch} with ${manifest.files.length} file(s) (simulated)`);
            return completed({ repository: `redbank/${serviceName}`, branch, domain, files: manifest.files.length, bytes: manifest.files.reduce((total, file) => total + file.bytes, 0), pullRequest: 'simulated', writtenTo, publishedAt: now() });
        },

        'fleet.developServices': async (ctx) => {
            if (!deps.children) throw new Error('fleet.developServices needs a child workflow starter');
            const { topology, requirements, estate, requestedBy } = ctx.input as { topology: TopologyOutcome; requirements: string; estate: string; requestedBy?: string };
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
            if (skipped.length > 0) deps.logger.warn(`[Activity] Fleet: no domain for ${skipped.join(', ')}; these contexts need a human to assign a domain.`);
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
