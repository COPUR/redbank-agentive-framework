import { z } from 'zod';
import type { Activity, ApprovalNotifier, ApprovalRequest } from '@redbank/shared-core';
import { DOMAIN_IDS, halted, IntentAttachmentSchema, OrdinalScoreSchema, RiskLevelSchema } from '@redbank/shared-core';
import type { WorkflowDefinition } from '../workflow';
import { createLocalActivities, imageAttachmentsOf, type BuildVsBuyOutcome, type LocalActivityDeps, type TopologyOutcome } from './local_activities';

export type { BuildVsBuyOutcome, LocalActivityDeps, TopologyOutcome } from './local_activities';
export { createLocalActivities } from './local_activities';

/**
 * Intent workflow: Provision_Sovereign_Ledger (v2, the full fleet).
 *
 *   1. assessTechDebt      agent5.assessTechDebt   is the component being replaced healthy enough to touch?
 *   2. evaluateBuildVsBuy  agent4.assess           should we build or buy? (model-scored, code-decided)
 *   3. requestCabApproval  hitl.requestCabApproval SUSPEND until the Change Advisory Board signs off
 *   4. proposeTopology     agent2.proposeTopology  bounded contexts + DDL for the target estate
 *   5. scanDesign          agent3.scanDesign       regulatory scan of the proposed design; violations HALT
 *   6. deploy              gitops.deploy           promote the generated schemas through GitOps
 *
 * Steps 3 and 6 are local activities of the orchestrator; the others run on the
 * agents (in-process in the demo, over HTTP in serve mode, Temporal workers in
 * the target deployment). The definition is identical in all three cases.
 */
const DecisionScoresSchema = z.object({
    sovereignty: OrdinalScoreSchema,
    apiCustomization: OrdinalScoreSchema,
    sla: OrdinalScoreSchema,
    tco: OrdinalScoreSchema
});

export const ProvisionSovereignLedgerInputSchema = z.object({
    /** Estate the ledger belongs to, e.g. "Retail Core (AE)". */
    estate: z.string().min(1).max(200),
    initiative: z.string().min(1).max(200),
    /** Business and regulatory requirements (free text; PII is masked by the agents). */
    requirements: z.string().min(1).max(20_000),
    requestedBy: z.string().max(200).optional(),
    /** SaaS alternative as scored by procurement (Agent 4 matrix). */
    buySaaS: DecisionScoresSchema,
    saasVendor: z.string().max(200).optional(),
    /** CMDB record of the component being replaced (Agent 5 technical-debt assessment). */
    currentComponent: z.object({
        component: z.string().min(1).max(200),
        changeType: z.enum(['DISCOVERED', 'UPDATED', 'DEPLOYED_OUT_OF_BAND', 'DECOMMISSIONED']).default('UPDATED'),
        attributes: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
        description: z.string().max(20_000).default('')
    }),
    /** CMDB export of the estate (Agent 2 topology). */
    cmdbExport: z.string().min(1).max(200_000),
    /** Structured facts about the intended design, checked deterministically by Agent 3. */
    designFacts: z
        .object({
            databaseQuery: z.string().max(100).optional(),
            hasFapi2: z.boolean().optional(),
            hasMtls: z.boolean().optional()
        })
        .default({}),
    /** Multimodal inputs admitted by the gateway: architecture diagrams of the estate go to Agent 2's vision tier. */
    attachments: z.array(IntentAttachmentSchema).max(32).optional()
});
export type ProvisionSovereignLedgerInput = z.infer<typeof ProvisionSovereignLedgerInputSchema>;

export const ProvisionSovereignLedger: WorkflowDefinition = {
    name: 'Provision_Sovereign_Ledger',
    version: 2,
    inputSchema: ProvisionSovereignLedgerInputSchema,
    steps: [
        { name: 'assessTechDebt', activity: 'agent5.assessTechDebt', input: (input) => (input as ProvisionSovereignLedgerInput).currentComponent },
        {
            name: 'evaluateBuildVsBuy',
            activity: 'agent4.assess',
            input: (input) => {
                const { initiative, requirements, buySaaS, saasVendor } = input as ProvisionSovereignLedgerInput;
                return { initiative, requirements, buySaaS, saasVendor };
            }
        },
        {
            name: 'requestCabApproval',
            activity: 'hitl.requestCabApproval',
            input: (input, outputs) => ({ initiative: (input as ProvisionSovereignLedgerInput).initiative, evaluation: outputs.evaluateBuildVsBuy, debt: outputs.assessTechDebt })
        },
        {
            name: 'proposeTopology',
            activity: 'agent2.proposeTopology',
            input: (input) => {
                const { estate, cmdbExport, attachments } = input as ProvisionSovereignLedgerInput;
                return { estateName: estate, cmdbExport, diagrams: imageAttachmentsOf(attachments) };
            }
        },
        {
            name: 'scanDesign',
            activity: 'agent3.scanDesign',
            input: (input, outputs, meta) => buildLldSubmission(input as ProvisionSovereignLedgerInput, outputs.proposeTopology as TopologyOutcome, meta.workflowId)
        },
        {
            name: 'deploy',
            activity: 'gitops.deploy',
            input: (input, outputs) => ({ estate: (input as ProvisionSovereignLedgerInput).estate, topology: outputs.proposeTopology, approval: outputs.requestCabApproval })
        }
    ]
};

/** The design under review is the topology Agent 2 produced, attributed to that agent so a CRITICAL finding can contain it. */
export function buildLldSubmission(input: ProvisionSovereignLedgerInput, topology: TopologyOutcome, workflowId: string): Record<string, unknown> {
    const contexts = topology.boundedContexts.map((context) => `- ${context.name}: ${context.databases.join(', ')} (${context.migrationPattern}${context.isCde ? ', CDE' : ''})`).join('\n');
    return {
        lldId: `LLD-${workflowId}`,
        service: topology.boundedContexts[0]?.name ?? input.initiative,
        content:
            `Low-level design generated for initiative "${input.initiative}" in estate "${input.estate}".\n` +
            `Requirements:\n${input.requirements}\n\nProposed bounded contexts:\n${contexts}\n` +
            (topology.rationale ? `Rationale: ${topology.rationale}\n` : '') +
            `Schemas:\n${Object.values(topology.ddl).join('\n')}`,
        facts: input.designFacts,
        origin: { agentId: 'agent2-topographer', workload: 'agent2-topographer', namespace: 'agents', spiffeId: 'spiffe://redbank.local/ns/agents/sa/agent2-topographer' }
    };
}

export interface DemoActivityDeps extends Omit<LocalActivityDeps, 'notifier'> {
    /** Notifier for the approval gate; defaults to a stub that calls `onApprovalRequested`. */
    notifier?: ApprovalNotifier;
    /** Called when the approval gate suspends the workflow (tests, standalone demo). */
    onApprovalRequested?: (request: ApprovalRequest) => Promise<void> | void;
}

/**
 * Scripted stand-ins for the agents (the five governance agents and the seven
 * domain developers), for the orchestrator's standalone demo and its tests:
 * they return representative outputs without any model. Includes the local
 * activities, so the result is a complete in-process fleet.
 */
export function createDemoActivities(deps: DemoActivityDeps): Record<string, Activity> {
    const { onApprovalRequested, notifier, ...local } = deps;
    const activities: Record<string, Activity> = {
        ...createLocalActivities({ ...local, notifier: notifier ?? { name: 'demo-notifier', notify: async (request) => void (await onApprovalRequested?.(request)) } })
    };
    for (const domain of DOMAIN_IDS) {
        activities[`${domain}.designService`] = async (ctx) => {
            const request = ctx.input as { boundedContext: { name: string } };
            deps.logger.info(`[Activity] ${domain} domain agent (demo): designing a service for ${request.boundedContext.name}...`);
            const serviceName = `${domain}-${request.boundedContext.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
            return {
                blueprint: {
                    domain,
                    boundedContext: request.boundedContext.name,
                    design: { serviceName, summary: `${request.boundedContext.name} as a ${domain} microservice (demo)`, security: { externalExposure: domain !== 'ledger', authentication: domain !== 'ledger' ? 'FAPI2' : 'MTLS_INTERNAL', dataResidency: 'UAE' }, aggregates: [], commands: [], queries: [], events: [], dependencies: [] },
                    adjustments: [],
                    riskLevel: domain === 'cards' ? 'CRITICAL' : 'HIGH',
                    pciScope: domain === 'cards' ? 'CDE' : 'CONNECTED',
                    regulations: [],
                    fingerprint: 'demo0000deadbeef',
                    designedAt: new Date().toISOString()
                },
                ungroundedTerms: [],
                grounding: { grounded: true, issues: [] },
                costUsd: 0,
                cached: false,
                attempts: 1
            };
        };
        activities[`${domain}.generateService`] = async (ctx) => {
            const { blueprint } = ctx.input as { blueprint: { design: { serviceName: string } } };
            deps.logger.info(`[Activity] ${domain} domain agent (demo): generating the scaffold of ${blueprint.design.serviceName}...`);
            const files = [{ path: 'README.md', content: `# ${blueprint.design.serviceName}\n\nDemo scaffold.\n` }];
            return { files, manifest: { serviceName: blueprint.design.serviceName, domain, files: files.map((file) => ({ path: file.path, bytes: file.content.length, sha256: 'demo' })), fingerprint: 'demo0000deadbeef', generatedAt: new Date().toISOString() } };
        };
    }
    return {
        ...activities,
        'agent5.assessTechDebt': async (ctx) => {
            const { component } = ctx.input as { component: string };
            deps.logger.info(`[Activity] Agent 5 (demo): calculating Technical Debt Index for ${component}...`);
            return { component, debt: { tdi: 15, techRadar: 'HOLD', raiseEpic: true }, epicKey: 'TECH-DEBT-1042' };
        },
        'agent4.assess': async (ctx) => {
            const { initiative } = ctx.input as { initiative: string };
            deps.logger.info('[Activity] Agent 4 (demo): evaluating Build vs Buy matrix...');
            const outcome: BuildVsBuyOutcome = {
                initiative,
                matrix: { decision: 'BUILD_CUSTOM', buildScore: 2.75, buyScore: 1.7, margin: 1.05 },
                riskLevel: 'HIGH',
                assessment: { estimatedBuildCostUsd: 2_400_000 }
            };
            return outcome;
        },
        'agent2.proposeTopology': async (ctx) => {
            const { estateName } = ctx.input as { estateName: string };
            deps.logger.info('[Activity] Agent 2 (demo): generating database-per-service topology...');
            const topology: TopologyOutcome = {
                estate: estateName,
                boundedContexts: [
                    { name: 'Account Service', databases: ['ORA-CORE-01'], isCde: false, migrationPattern: 'STRANGLER_FIG', domain: 'accounts' },
                    { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG', domain: 'cards' }
                ],
                ddl: { 'Account Service': 'CREATE TABLE tbl_accounts (...);', 'Card Service (CDE)': 'CREATE TABLE tbl_cards (...);' },
                estimatedMonthlyCostUsd: 4_500
            };
            return topology;
        },
        'agent3.scanDesign': async (ctx) => {
            const submission = ctx.input as { lldId: string; facts: { databaseQuery?: string; hasFapi2?: boolean } };
            deps.logger.info(`[Activity] Agent 3 (demo): scanning ${submission.lldId} for regulatory violations...`);
            if (submission.facts.databaseQuery === 'CDE_DIRECT_ACCESS' && submission.facts.hasFapi2 === false) {
                return halted(`${submission.lldId}: CDE_DIRECT_ACCESS_DETECTED (TRA-PCI-v4-012); GitOps deployment halted`);
            }
            return { lldId: submission.lldId, haltPipeline: false, tra: null };
        }
    };
}

export { RiskLevelSchema };

/** Representative intent for demos and tests (PII on purpose: the agents mask it before inference). */
export const demoIntent: ProvisionSovereignLedgerInput = {
    estate: 'Retail Core (AE)',
    initiative: 'Sovereign Ledger for Retail Deposits',
    requirements:
        'Replace the Oracle ledger with a cloud-native ledger hosted in the UAE region only. ' +
        'Must expose FAPI 2.0 APIs, support AED and multi-currency, and keep all customer data in-country. ' +
        'Programme sponsor: cfo@redbank.ae.',
    requestedBy: 'lead.architect',
    buySaaS: { sovereignty: 1, apiCustomization: 2, sla: 3, tco: 1 },
    saasVendor: 'LedgerCloud (EU-hosted SaaS)',
    currentComponent: {
        component: 'Cards_Domain_Oracle_DB',
        changeType: 'DEPLOYED_OUT_OF_BAND',
        attributes: { engine: 'Oracle 19c', sharedBy: 4, deployedBy: 'dba.oncall@redbank.local' },
        description: 'Hotfix applied directly on the production Oracle instance shared by the cards, accounts and loans monolith. DBA PAN test row: 4111-1111-1111-1111.'
    },
    cmdbExport:
        'CMDB export 2026-09-28\n' +
        'CI: ORA-CORE-01 | Oracle 19c | owner: Monolithic Core Banking | tables: ACCOUNTS, CARDS, CARD_PAN_VAULT\n' +
        'CI: PG-CHANNEL-02 | PostgreSQL 16 | owner: Mobile Channel | tables: SESSIONS, DEVICES\n' +
        'Note from DBA (contact dba@redbank.local): test PAN 4111-1111-1111-1111 present in CARD_PAN_VAULT sample rows.',
    designFacts: { hasFapi2: true, hasMtls: true }
};

/** The same intent with a design that bypasses the tokenisation boundary: Agent 3 halts the pipeline. */
export const demoViolationIntent: ProvisionSovereignLedgerInput = {
    ...demoIntent,
    initiative: 'Sovereign Ledger for Retail Deposits (direct CDE reads)',
    designFacts: { databaseQuery: 'CDE_DIRECT_ACCESS', hasFapi2: false, hasMtls: true }
};
