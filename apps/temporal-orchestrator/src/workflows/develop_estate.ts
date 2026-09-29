import { z } from 'zod';
import { IntentAttachmentSchema } from '@redbank/shared-core';
import type { WorkflowDefinition } from '../workflow';
import { imageAttachmentsOf, type TopologyOutcome } from './local_activities';

/**
 * Intent workflow: Develop_Estate (v2) — "build the microservices for this estate".
 *
 *   1. proposeTopology    agent2.proposeTopology   bounded contexts (each tagged with its owning domain) + DDL
 *   2. assignDomains      fleet.assignDomains      contexts without an owning domain are put to a human, who
 *                                                  assigns them (`<context>=<domain>` in the comment) or leaves
 *                                                  them out; a denial is an answer, not a veto
 *   3. developServices    fleet.developServices    one child Develop_Domain_Microservice per context, routed to
 *                                                  the matching domain agent; SUSPENDS until every child finishes
 *   4. summariseServices  fleet.summariseServices  what was published, halted or failed
 *
 * Each child carries its own CAB gate, so a large estate produces one approval
 * per service rather than one blanket approval.
 */
export const DevelopEstateInputSchema = z.object({
    estate: z.string().min(1).max(200),
    /** CMDB export of the estate (Agent 2 topology). */
    cmdbExport: z.string().min(1).max(200_000),
    /** Requirements every generated service must satisfy (free text; PII is masked by the agents). */
    requirements: z.string().min(1).max(20_000),
    requestedBy: z.string().max(200).optional(),
    /** Multimodal inputs admitted by the gateway: architecture diagrams of the estate go to Agent 2's vision tier. */
    attachments: z.array(IntentAttachmentSchema).max(32).optional()
});
export type DevelopEstateInput = z.infer<typeof DevelopEstateInputSchema>;

export const DevelopEstate: WorkflowDefinition = {
    name: 'Develop_Estate',
    version: 2,
    inputSchema: DevelopEstateInputSchema,
    steps: [
        {
            name: 'proposeTopology',
            activity: 'agent2.proposeTopology',
            input: (input) => {
                const { estate, cmdbExport, attachments } = input as DevelopEstateInput;
                return { estateName: estate, cmdbExport, diagrams: imageAttachmentsOf(attachments) };
            }
        },
        {
            name: 'assignDomains',
            activity: 'fleet.assignDomains',
            input: (input, outputs) => ({ topology: outputs.proposeTopology as TopologyOutcome, estate: (input as DevelopEstateInput).estate }),
            onDenied: 'continue'
        },
        {
            name: 'developServices',
            activity: 'fleet.developServices',
            input: (input, outputs) => ({
                topology: outputs.proposeTopology as TopologyOutcome,
                requirements: (input as DevelopEstateInput).requirements,
                estate: (input as DevelopEstateInput).estate,
                requestedBy: (input as DevelopEstateInput).requestedBy
            })
        },
        {
            name: 'summariseServices',
            activity: 'fleet.summariseServices',
            input: (_input, outputs) => outputs.developServices
        }
    ]
};

/** Representative intent for demos and tests. */
export const demoEstateIntent: DevelopEstateInput = {
    estate: 'Retail Core (AE)',
    cmdbExport:
        'CMDB export 2026-09-28\n' +
        'CI: ORA-CORE-01 | Oracle 19c | owner: Monolithic Core Banking | tables: ACCOUNTS, CARDS, CARD_PAN_VAULT\n' +
        'CI: PG-CHANNEL-02 | PostgreSQL 16 | owner: Mobile Channel | tables: SESSIONS, DEVICES\n' +
        'Note from DBA (contact dba@redbank.local): test PAN 4111-1111-1111-1111 present in CARD_PAN_VAULT sample rows.',
    requirements:
        'Carve the retail core into database-per-service microservices. All customer data stays in the UAE; ' +
        'external APIs follow the CBUAE FAPI 2.0 profile; every state change is auditable; cardholder data is tokenised at the boundary.',
    requestedBy: 'lead.architect'
};
