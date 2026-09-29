import { z } from 'zod';
import { BoundaryAnalysisSchema, DataClassificationSchema, DomainIdSchema, RiskLevelSchema } from '@redbank/shared-core';

/**
 * Contracts of the domain developer agent.
 *
 *   ServiceRequest    what the agent is asked to build (from the orchestrator, Agent 2's topology or a human)
 *   ServiceDesign     what the model proposes (the only place a model has a say)
 *   ServiceBlueprint  the design after the domain policy: what actually gets generated
 */
const identifier = z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'identifier');
const kebab = z.string().min(3).max(60).regex(/^[a-z][a-z0-9-]*[a-z0-9]$/, 'kebab-case');

export const ServiceRequestSchema = z.object({
    domain: DomainIdSchema,
    /** The bounded context this service implements (typically one of Agent 2's). */
    boundedContext: z.object({
        name: z.string().min(1).max(120),
        databases: z.array(z.string()).default([]),
        isCde: z.boolean().optional(),
        migrationPattern: z.string().optional()
    }),
    /** Functional and regulatory requirements (free text; PII is masked before inference). */
    requirements: z.string().min(1).max(20_000),
    estate: z.string().max(200).optional(),
    /** Existing DDL or data model to migrate from (Agent 2 output), if any. */
    existingSchema: z.string().max(100_000).optional(),
    /** Service name to use instead of the generated one. */
    serviceName: kebab.optional()
});
export type ServiceRequest = z.infer<typeof ServiceRequestSchema>;

export const FieldTypeSchema = z.enum(['string', 'integer', 'decimal', 'boolean', 'timestamp', 'date', 'uuid', 'enum', 'json']);
export type FieldType = z.infer<typeof FieldTypeSchema>;

export const ProtectionSchema = z.enum(['NONE', 'TOKENISED', 'ENCRYPTED', 'HASHED']);
export type Protection = z.infer<typeof ProtectionSchema>;

export const FieldSchema = z.object({
    name: identifier.describe('camelCase field name'),
    type: FieldTypeSchema,
    classification: DataClassificationSchema.describe('PUBLIC | INTERNAL | CONFIDENTIAL | RESTRICTED (PAN, identity documents, credentials)'),
    required: z.boolean().default(true),
    description: z.string().max(300).optional(),
    enumValues: z.array(z.string().min(1).max(64)).max(32).optional(),
    /** Set by policy, never by the model. */
    protection: ProtectionSchema.default('NONE')
});
export type Field = z.infer<typeof FieldSchema>;

export const AggregateSchema = z.object({
    name: identifier.describe('PascalCase aggregate root, e.g. CardAccount'),
    description: z.string().max(400),
    /** Field holding the identity of the aggregate (must be one of `fields`). */
    identifier: identifier,
    fields: z.array(FieldSchema).min(1).max(40)
});
export type Aggregate = z.infer<typeof AggregateSchema>;

export const CommandSchema = z.object({
    name: identifier.describe('Imperative camelCase, e.g. authoriseTransaction'),
    description: z.string().max(400),
    aggregate: identifier,
    inputFields: z.array(identifier).max(40).default([]),
    /** Name of the domain event emitted on success, if any. */
    emits: identifier.optional()
});
export type Command = z.infer<typeof CommandSchema>;

export const QuerySchema = z.object({
    name: identifier.describe('camelCase, e.g. getCardAccount'),
    description: z.string().max(400),
    aggregate: identifier,
    parameters: z.array(identifier).max(20).default([])
});
export type Query = z.infer<typeof QuerySchema>;

export const DomainEventSchema = z.object({
    name: identifier.describe('PascalCase past tense, e.g. TransactionAuthorised'),
    description: z.string().max(400),
    aggregate: identifier,
    fields: z.array(identifier).max(40).default([])
});
export type DomainEvent = z.infer<typeof DomainEventSchema>;

export const DependencySchema = z.object({
    service: kebab.describe('Service this one depends on, e.g. ledger-postings'),
    purpose: z.string().max(300),
    kind: z.enum(['sync', 'async'])
});

export const SecurityProfileSchema = z.object({
    /** True when the API is reachable from outside the mesh (channels, third parties). */
    externalExposure: z.boolean(),
    authentication: z.enum(['FAPI2', 'MTLS_INTERNAL']),
    dataResidency: z.literal('UAE').default('UAE')
});

/** The model's proposal. Everything here is re-checked by the domain policy before generation. */
export const ServiceDesignSchema = z.object({
    serviceName: kebab.describe('kebab-case, e.g. cards-authorisation'),
    summary: z.string().min(1).max(600),
    bianServiceDomain: z.string().min(1).max(120),
    aggregates: z.array(AggregateSchema).min(1).max(12),
    commands: z.array(CommandSchema).min(1).max(40),
    queries: z.array(QuerySchema).max(40).default([]),
    events: z.array(DomainEventSchema).max(40).default([]),
    dependencies: z.array(DependencySchema).max(20).default([]),
    security: SecurityProfileSchema,
    rationale: z.string().max(2_000).optional()
});
export type ServiceDesign = z.infer<typeof ServiceDesignSchema>;

export const PolicyAdjustmentSchema = z.object({
    rule: z.string(),
    detail: z.string(),
    /** `blocking` findings would have halted; the policy repaired the design instead and says so. */
    severity: z.enum(['info', 'warning', 'blocking'])
});
export type PolicyAdjustment = z.infer<typeof PolicyAdjustmentSchema>;

export const ServiceBlueprintSchema = z.object({
    domain: DomainIdSchema,
    boundedContext: z.string(),
    design: ServiceDesignSchema,
    adjustments: z.array(PolicyAdjustmentSchema),
    riskLevel: RiskLevelSchema,
    pciScope: z.enum(['CDE', 'CONNECTED', 'NONE']),
    regulations: z.array(z.string()),
    /** SHA-256 over the design: the same blueprint always generates the same scaffold. */
    fingerprint: z.string(),
    designedAt: z.string(),
    /** Context map the design was framed with (analysis skill); documented in the scaffold. */
    analysis: BoundaryAnalysisSchema.optional()
});
export type ServiceBlueprint = z.infer<typeof ServiceBlueprintSchema>;

export interface GeneratedFile {
    path: string;
    content: string;
}

export interface ScaffoldManifest {
    serviceName: string;
    domain: string;
    files: Array<{ path: string; bytes: number; sha256: string }>;
    fingerprint: string;
    generatedAt: string;
}
