import { z } from 'zod';
import { DomainIdSchema, type RiskLevel } from '@redbank/shared-core';
import type { WorkflowDefinition } from '../workflow';
import type { ApprovalGateInput, GroundingReviewInput } from './local_activities';

/**
 * Intent workflow: Develop_Domain_Microservice (v2).
 *
 *   1. designService     <domain>.designService    learning skill, boundary analysis, then the model proposes a
 *                                                  design in the domain language; the domain policy repairs it
 *   2. reviewDesign      hitl.reviewGrounding      terms the design uses outside the requirement and the language
 *                                                  wait for a human (approve = learn them, deny = reject); grounded
 *                                                  designs pass straight through
 *   3. scanDesign        agent3.scanDesign         regulatory scan of the blueprint (violations HALT)
 *   4. requestApproval   hitl.requestApproval      CAB gate (suspends from HIGH risk; CDE scaffolds are CRITICAL)
 *   5. generateService   <domain>.generateService  deterministic scaffold from the approved blueprint; accepted terms
 *                                                  and the design's own names enter the domain language
 *   6. publishScaffold   gitops.publishScaffold    hand the scaffold to source control (PR), optionally write it
 *
 * The activity of steps 1 and 5 is chosen at run time from the requested domain,
 * so one definition serves every domain agent.
 */
export const DevelopDomainMicroserviceInputSchema = z.object({
    domain: DomainIdSchema,
    boundedContext: z.object({
        name: z.string().min(1).max(120),
        databases: z.array(z.string()).default([]),
        isCde: z.boolean().optional(),
        migrationPattern: z.string().optional()
    }),
    requirements: z.string().min(1).max(20_000),
    estate: z.string().max(200).optional(),
    existingSchema: z.string().max(100_000).optional(),
    serviceName: z
        .string()
        .regex(/^[a-z][a-z0-9-]*[a-z0-9]$/)
        .max(60)
        .optional(),
    requestedBy: z.string().max(200).optional()
});
export type DevelopDomainMicroserviceInput = z.infer<typeof DevelopDomainMicroserviceInputSchema>;

/** Shape of `<domain>.designService`'s output as consumed by the later steps. */
export interface DesignOutcome {
    /** Terms the grounding check flagged (empty when the design is grounded). */
    ungroundedTerms?: string[];
    grounding?: { grounded: boolean; issues: Array<{ path: string; message: string; term?: string }> };
    blueprint: {
        domain: string;
        boundedContext: string;
        design: {
            serviceName: string;
            summary: string;
            bianServiceDomain?: string;
            aggregates: Array<{ name: string; identifier?: string; fields: Array<{ name: string; type: string; classification: string; protection: string }> }>;
            commands: Array<{ name: string; aggregate: string; emits?: string }>;
            queries: Array<{ name: string; aggregate: string }>;
            events: Array<{ name: string }>;
            dependencies: Array<{ service: string; kind: string; purpose: string }>;
            security: { externalExposure: boolean; authentication: 'FAPI2' | 'MTLS_INTERNAL'; dataResidency: string };
        };
        adjustments: Array<{ rule: string; detail: string; severity: 'info' | 'warning' | 'blocking' }>;
        riskLevel: RiskLevel;
        pciScope: string;
        regulations: string[];
        fingerprint: string;
    };
}

export const DevelopDomainMicroservice: WorkflowDefinition = {
    name: 'Develop_Domain_Microservice',
    version: 2,
    inputSchema: DevelopDomainMicroserviceInputSchema,
    steps: [
        {
            name: 'designService',
            activity: (input) => `${(input as DevelopDomainMicroserviceInput).domain}.designService`,
            input: (input) => {
                const { requestedBy: _requestedBy, ...request } = input as DevelopDomainMicroserviceInput;
                return request;
            }
        },
        {
            name: 'reviewDesign',
            activity: 'hitl.reviewGrounding',
            input: (input, outputs): GroundingReviewInput => {
                const design = outputs.designService as DesignOutcome;
                return {
                    serviceName: design.blueprint.design.serviceName,
                    domain: design.blueprint.domain,
                    boundedContext: design.blueprint.boundedContext,
                    ungroundedTerms: design.ungroundedTerms ?? [],
                    issues: design.grounding?.issues,
                    requestedBy: (input as DevelopDomainMicroserviceInput).requestedBy
                };
            }
        },
        {
            name: 'scanDesign',
            activity: 'agent3.scanDesign',
            input: (input, outputs, meta) => buildBlueprintLld(input as DevelopDomainMicroserviceInput, (outputs.designService as DesignOutcome).blueprint, meta.workflowId)
        },
        {
            name: 'requestApproval',
            activity: 'hitl.requestApproval',
            input: (input, outputs, meta): ApprovalGateInput => {
                const { blueprint } = outputs.designService as DesignOutcome;
                const blocking = blueprint.adjustments.filter((adjustment) => adjustment.severity === 'blocking');
                return {
                    subject: blueprint.design.serviceName,
                    riskLevel: blueprint.riskLevel,
                    context:
                        `CAB approval to scaffold '${blueprint.design.serviceName}' (${blueprint.domain}, PCI scope ${blueprint.pciScope}, risk ${blueprint.riskLevel}, ` +
                        `${blueprint.design.aggregates.length} aggregate(s), ${blueprint.design.commands.length} command(s), ${blueprint.design.security.externalExposure ? 'external API' : 'internal API'}; ` +
                        `${blueprint.adjustments.length} policy adjustment(s)${blocking.length > 0 ? `, ${blocking.length} blocking: ${blocking.map((adjustment) => adjustment.rule).join(', ')}` : ''}) in workflow ${meta.workflowId}` +
                        ((input as DevelopDomainMicroserviceInput).requestedBy ? ` requested by ${(input as DevelopDomainMicroserviceInput).requestedBy}` : ''),
                    metadata: { domain: blueprint.domain, boundedContext: blueprint.boundedContext, fingerprint: blueprint.fingerprint, riskLevel: blueprint.riskLevel }
                };
            }
        },
        {
            name: 'generateService',
            activity: (input) => `${(input as DevelopDomainMicroserviceInput).domain}.generateService`,
            input: (_input, outputs) => {
                const design = outputs.designService as DesignOutcome;
                const review = outputs.reviewDesign as { approval?: { approved: boolean; approver: string } } | undefined;
                const accepted = review?.approval?.approved ? (design.ungroundedTerms ?? []) : [];
                return { blueprint: design.blueprint, acceptedTerms: accepted, acceptedBy: accepted.length > 0 ? review?.approval?.approver : undefined };
            }
        },
        {
            name: 'publishScaffold',
            activity: 'gitops.publishScaffold',
            input: (_input, outputs) => {
                const { blueprint } = outputs.designService as DesignOutcome;
                const generated = outputs.generateService as { files: unknown[]; manifest: unknown };
                return { serviceName: blueprint.design.serviceName, domain: blueprint.domain, boundedContext: blueprint.boundedContext, riskLevel: blueprint.riskLevel, fingerprint: blueprint.fingerprint, files: generated.files, manifest: generated.manifest };
            }
        }
    ]
};

/** The design under review, phrased so Agent 3 sees the same facts a human reviewer would. */
export function buildBlueprintLld(input: DevelopDomainMicroserviceInput, blueprint: DesignOutcome['blueprint'], workflowId: string): Record<string, unknown> {
    const { design } = blueprint;
    const restricted = design.aggregates.flatMap((aggregate) => aggregate.fields.filter((field) => field.classification === 'RESTRICTED').map((field) => `${aggregate.name}.${field.name} (${field.protection.toLowerCase()})`));
    const content =
        `Low-level design generated by the ${blueprint.domain} domain agent for service "${design.serviceName}" (bounded context "${blueprint.boundedContext}"${input.estate ? `, estate "${input.estate}"` : ''}).\n` +
        `Summary: ${design.summary}\n` +
        `Exposure: ${design.security.externalExposure ? `external, ${design.security.authentication}` : 'internal only, Istio STRICT mTLS'}; data residency ${design.security.dataResidency}; PCI scope ${blueprint.pciScope}.\n` +
        `Aggregates: ${design.aggregates.map((aggregate) => `${aggregate.name} [${aggregate.fields.map((field) => field.name).join(', ')}]`).join('; ') || 'none'}\n` +
        `Restricted data: ${restricted.join(', ') || 'none'}\n` +
        `Commands: ${design.commands.map((command) => command.name).join(', ') || 'none'}; queries: ${design.queries.map((query) => query.name).join(', ') || 'none'}; events: ${design.events.map((event) => event.name).join(', ') || 'none'}\n` +
        `Dependencies: ${design.dependencies.map((dependency) => `${dependency.service} (${dependency.kind})`).join(', ') || 'none'}\n` +
        `Policy adjustments: ${blueprint.adjustments.map((adjustment) => `[${adjustment.severity}] ${adjustment.rule}: ${adjustment.detail}`).join(' | ') || 'none'}\n` +
        `Requirements:\n${input.requirements}`;
    return {
        lldId: `LLD-${workflowId}`,
        service: design.serviceName,
        content,
        facts: {
            hasFapi2: design.security.externalExposure ? design.security.authentication === 'FAPI2' : true,
            hasMtls: true
        },
        origin: { agentId: `domain-${blueprint.domain}`, workload: `domain-${blueprint.domain}`, namespace: 'agents', spiffeId: `spiffe://redbank.local/ns/agents/sa/domain-${blueprint.domain}` }
    };
}
