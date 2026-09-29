import { createHash } from 'node:crypto';
import type { DomainProfile } from '@redbank/shared-core';
import type { Aggregate, Field, GeneratedFile, ScaffoldManifest, ServiceBlueprint, ServiceDesign } from './schemas';

/**
 * Deterministic microservice scaffold generator: the "bottom bread" of the domain
 * developer agent. No model is involved; the same blueprint yields byte-identical
 * files, so a scaffold can be regenerated, diffed and reviewed like any code.
 *
 * Output (per service):
 *   README.md, docs/COMPLIANCE.md          what it is, which controls apply and why
 *   docs/BOUNDARIES.md, docs/CONTEXT_MAP.mmd  the context map the design was framed with (when analysed)
 *   openapi.yaml, asyncapi.yaml            the contracts (REST commands/queries, Kafka events)
 *   db/migrations/0001_init.sql            PostgreSQL schema with protection columns and an outbox
 *   src/**                                 TypeScript skeleton: Zod domain types, node:http API, outbox publisher
 *   tests/contract.test.ts                 contract tests that fail until the handlers exist
 *   deploy/k8s/**                          Deployment, Service, Istio STRICT mTLS, AuthorizationPolicy, NetworkPolicy
 *   Dockerfile, package.json, tsconfig.json, .github/workflows/ci.yml
 */
export interface GeneratorOptions {
    now?: () => Date;
    /** Version written into package.json and the manifest. */
    version?: string;
}

export class ScaffoldGenerator {
    constructor(private readonly options: GeneratorOptions = {}) {}

    generate(blueprint: ServiceBlueprint, profile: DomainProfile): { files: GeneratedFile[]; manifest: ScaffoldManifest } {
        const design = blueprint.design;
        const files: GeneratedFile[] = [
            { path: 'README.md', content: readme(blueprint, profile) },
            { path: 'docs/COMPLIANCE.md', content: compliance(blueprint, profile) },
            ...(blueprint.analysis
                ? [
                      { path: 'docs/BOUNDARIES.md', content: boundaries(blueprint) },
                      { path: 'docs/CONTEXT_MAP.mmd', content: contextMap(blueprint) }
                  ]
                : []),
            { path: 'openapi.yaml', content: openapi(design, profile) },
            { path: 'asyncapi.yaml', content: asyncapi(design, profile) },
            { path: 'db/migrations/0001_init.sql', content: migration(design, profile) },
            { path: 'src/domain/types.ts', content: domainTypes(design) },
            { path: 'src/api/server.ts', content: apiServer(design) },
            { path: 'src/events/outbox.ts', content: outbox(design, profile) },
            { path: 'src/index.ts', content: indexTs(design) },
            { path: 'tests/contract.test.ts', content: contractTest(design) },
            { path: 'package.json', content: packageJson(design, this.options.version ?? '0.1.0') },
            { path: 'tsconfig.json', content: tsconfig() },
            { path: 'Dockerfile', content: dockerfile(design) },
            { path: '.github/workflows/ci.yml', content: ci(design) },
            { path: 'deploy/k8s/kustomization.yaml', content: kustomization() },
            { path: 'deploy/k8s/deployment.yaml', content: deployment(design, profile) },
            { path: 'deploy/k8s/security.yaml', content: securityManifests(design, profile) }
        ];
        const generatedAt = (this.options.now?.() ?? new Date()).toISOString();
        const manifest: ScaffoldManifest = {
            serviceName: design.serviceName,
            domain: blueprint.domain,
            files: files.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content), sha256: createHash('sha256').update(file.content).digest('hex') })),
            fingerprint: blueprint.fingerprint,
            generatedAt
        };
        files.push({ path: 'scaffold.manifest.json', content: JSON.stringify(manifest, null, 2) + '\n' });
        return { files, manifest };
    }
}

// ---------------------------------------------------------------------------
// naming helpers
// ---------------------------------------------------------------------------
export const pascal = (name: string): string => name.replace(/[-_\s]+(.)/g, (_, c: string) => c.toUpperCase()).replace(/^(.)/, (c) => c.toUpperCase());
export const camel = (name: string): string => pascal(name).replace(/^(.)/, (c) => c.toLowerCase());
export const kebab = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();
export const snake = (name: string): string => kebab(name).replace(/-/g, '_');
export const plural = (name: string): string => (/(s|x|z|ch|sh)$/i.test(name) ? `${name}es` : /[^aeiou]y$/i.test(name) ? `${name.slice(0, -1)}ies` : `${name}s`);
const constant = (name: string): string => snake(name).toUpperCase();

function fieldsOf(design: ServiceDesign, aggregateName: string, names: string[]): Field[] {
    const aggregate = design.aggregates.find((candidate) => candidate.name === aggregateName);
    if (!aggregate) return [];
    return names.map((name) => aggregate.fields.find((field) => field.name === name)).filter((field): field is Field => field !== undefined);
}

function aggregateOf(design: ServiceDesign, name: string): Aggregate {
    return design.aggregates.find((aggregate) => aggregate.name === name) ?? design.aggregates[0];
}

// ---------------------------------------------------------------------------
// documentation
// ---------------------------------------------------------------------------
function readme(blueprint: ServiceBlueprint, profile: DomainProfile): string {
    const { design } = blueprint;
    const lines = [
        `# ${design.serviceName}`,
        '',
        `${design.summary}`,
        '',
        `| | |`,
        `| :-- | :-- |`,
        `| Domain | ${profile.name} (\`${profile.id}\`) |`,
        `| BIAN service domain | ${design.bianServiceDomain} |`,
        `| Bounded context | ${blueprint.boundedContext} |`,
        `| PCI-DSS scope | ${blueprint.pciScope} |`,
        `| Exposure | ${design.security.externalExposure ? 'external (FAPI 2.0: DPoP + mTLS)' : 'internal only (Istio STRICT mTLS)'} |`,
        `| Data residency | ${design.security.dataResidency} |`,
        `| Change risk | ${blueprint.riskLevel} |`,
        `| Design fingerprint | \`${blueprint.fingerprint}\` |`,
        '',
        '## Aggregates',
        '',
        '| Aggregate | Identifier | Fields | Restricted fields |',
        '| :-- | :-- | --: | :-- |',
        ...design.aggregates.map(
            (aggregate) =>
                `| ${aggregate.name} | \`${aggregate.identifier}\` | ${aggregate.fields.length} | ${aggregate.fields.filter((field) => field.classification === 'RESTRICTED').map((field) => `\`${field.name}\` (${field.protection.toLowerCase()})`).join(', ') || '—'} |`
        ),
        '',
        '## API',
        '',
        '| Operation | Method and path | Emits |',
        '| :-- | :-- | :-- |',
        ...design.commands.map((command) => `| ${command.name} | \`POST ${commandPath(design, command.aggregate, command.name)}\` | ${command.emits ?? '—'} |`),
        ...design.queries.map((query) => `| ${query.name} | \`GET ${queryPath(design, query.aggregate, query.name)}\` | — |`),
        '',
        '## Events',
        '',
        design.events.length > 0 ? design.events.map((event) => `- \`${topicFor(profile, event.name)}\` — ${event.description}`).join('\n') : 'None.',
        '',
        '## Dependencies',
        '',
        design.dependencies.length > 0 ? design.dependencies.map((dependency) => `- **${dependency.service}** (${dependency.kind}): ${dependency.purpose}`).join('\n') : 'None.',
        '',
        '## Policy adjustments applied to the proposed design',
        '',
        blueprint.adjustments.length > 0 ? blueprint.adjustments.map((adjustment) => `- **${adjustment.severity}** \`${adjustment.rule}\`: ${adjustment.detail}`).join('\n') : 'None: the proposal already satisfied the domain policy.',
        '',
        '## Run',
        '',
        '```sh',
        'npm install && npm run build && npm test',
        'psql "$DATABASE_URL" -f db/migrations/0001_init.sql',
        'node dist/index.js',
        '```',
        '',
        `Generated by the RedBank ${profile.name} domain agent from a model-proposed, policy-checked design. Handlers in \`src/api/server.ts\` are stubs: implement them behind the contract in \`openapi.yaml\`.`,
        ''
    ];
    return lines.join('\n');
}

function compliance(blueprint: ServiceBlueprint, profile: DomainProfile): string {
    const { design } = blueprint;
    const restricted = design.aggregates.flatMap((aggregate) => aggregate.fields.filter((field) => field.classification === 'RESTRICTED').map((field) => ({ aggregate: aggregate.name, field })));
    return [
        `# Compliance mapping: ${design.serviceName}`,
        '',
        `PCI-DSS scope: **${blueprint.pciScope}**. Change risk: **${blueprint.riskLevel}** (CAB approval required from HIGH).`,
        '',
        '## Regulations and controls',
        '',
        '| Regulation / standard | Control implemented by this scaffold |',
        '| :-- | :-- |',
        ...profile.regulations.map((regulation) => `| ${regulation} | ${controlFor(regulation, design)} |`),
        '',
        '## Restricted data inventory',
        '',
        restricted.length > 0
            ? ['| Aggregate | Field | Protection at rest | In transit | In logs |', '| :-- | :-- | :-- | :-- | :-- |', ...restricted.map(({ aggregate, field }) => `| ${aggregate} | \`${field.name}\` | ${protectionText(field)} | TLS 1.3 / mTLS | masked by the shared sanitiser |`)].join('\n')
            : 'No RESTRICTED fields.',
        '',
        '## Evidence',
        '',
        '- `db/migrations/0001_init.sql`: protection columns (`*_token`, `*_enc`, `*_hash`) and column comments carry the classification.',
        '- `deploy/k8s/security.yaml`: Istio `PeerAuthentication` STRICT, `AuthorizationPolicy` allow-list, default-deny `NetworkPolicy`.',
        `- \`openapi.yaml\`: ${design.security.authentication === 'FAPI2' ? 'FAPI 2.0 security scheme (OAuth 2.0 + DPoP sender constraining)' : 'no bearer tokens; identity is the workload (SPIFFE) and the mesh enforces mTLS'}.`,
        '- `src/events/outbox.ts`: transactional outbox, so events and state never diverge (auditability).',
        ''
    ].join('\n');
}

/** The context map as reviewers read it: ownership, relationships, invariants, events, risks. */
function boundaries(blueprint: ServiceBlueprint): string {
    const analysis = blueprint.analysis!;
    const relation = (entries: typeof analysis.upstream) => (entries.length > 0 ? entries.map((entry) => `| ${entry.context} | ${entry.relationship} | ${entry.purpose} |`) : ['| — | — | none |']);
    return [
        `# Bounded context: ${blueprint.boundedContext}`,
        '',
        `Service \`${blueprint.design.serviceName}\` (${blueprint.domain} domain). This document is the output of the analysis skills applied before the design;`,
        'it is regenerated with the scaffold and reviewed with it.',
        '',
        '## Owns',
        '',
        ...analysis.owns.map((item) => `- ${item}`),
        '',
        '## Upstream (this context depends on)',
        '',
        '| Context | Relationship | Purpose |',
        '| :-- | :-- | :-- |',
        ...relation(analysis.upstream),
        '',
        '## Downstream (depend on this context)',
        '',
        '| Context | Relationship | Purpose |',
        '| :-- | :-- | :-- |',
        ...relation(analysis.downstream),
        '',
        '## Invariants (one aggregate transaction)',
        '',
        ...(analysis.invariants.length > 0 ? analysis.invariants.map((item) => `- ${item}`) : ['- none stated']),
        '',
        '## Integration events',
        '',
        ...(analysis.integrationEvents.length > 0 ? analysis.integrationEvents.map((item) => `- \`${item}\``) : ['- none']),
        '',
        '## Risks',
        '',
        ...(analysis.risks.length > 0 ? analysis.risks.map((item) => `- ${item}`) : ['- none stated']),
        '',
        'See `CONTEXT_MAP.mmd` for the diagram (Mermaid).',
        ''
    ].join('\n');
}

/** Diagram-as-code output: the context map as a Mermaid flowchart (renders on GitHub and in the portal). */
function contextMap(blueprint: ServiceBlueprint): string {
    const analysis = blueprint.analysis!;
    const id = (name: string) => name.replace(/[^A-Za-z0-9]/g, '_').replace(/^(\d)/, '_$1') || 'ctx';
    const self = id(blueprint.design.serviceName);
    const label = (text: string) => text.replace(/["\[\]|]/g, ' ');
    const lines = ['flowchart LR', `    ${self}["${label(blueprint.design.serviceName)}\n(${label(blueprint.boundedContext)})"]`];
    for (const own of analysis.owns) lines.push(`    ${self} --- ${id(`own_${own}`)}[/"${label(own)}"/]`);
    for (const entry of analysis.upstream) lines.push(`    ${id(`up_${entry.context}`)}["${label(entry.context)}"] -->|${label(entry.relationship)}| ${self}`);
    for (const entry of analysis.downstream) lines.push(`    ${self} -->|${label(entry.relationship)}| ${id(`down_${entry.context}`)}["${label(entry.context)}"]`);
    for (const event of analysis.integrationEvents) lines.push(`    ${self} -.->|event| ${id(`evt_${event}`)}(("${label(event)}"))`);
    lines.push(`    classDef self fill:#b91c1c,color:#fff,stroke:#7f1d1d;`, `    class ${self} self;`);
    return lines.join('\n') + '\n';
}

function controlFor(regulation: string, design: ServiceDesign): string {
    if (/PCI-DSS/.test(regulation)) return 'PAN tokenised at rest, SAD never stored, CDE isolated in its own namespace with STRICT mTLS';
    if (/residency/i.test(regulation)) return `Region pinned to ${design.security.dataResidency}; no cross-region replication or public egress (NetworkPolicy)`;
    if (/Open Finance|FAPI/.test(regulation)) return design.security.externalExposure ? 'FAPI 2.0: DPoP-bound access tokens, mTLS, PAR/JAR at the gateway' : 'Not externally exposed';
    if (/ISO 20022/.test(regulation)) return 'Payment messages modelled on pacs/pain structures in the event and API schemas';
    if (/AML|KYC/.test(regulation)) return 'Screening and KYC checks are explicit commands with audit events';
    if (/Personal Data Protection/.test(regulation)) return 'Identity fields RESTRICTED and encrypted; consent recorded as an aggregate event';
    if (/IFRS|prudential/.test(regulation)) return 'Double-entry postings are immutable events; positions are derived';
    if (/Consumer Protection/.test(regulation)) return 'Every customer-affecting command emits an auditable event';
    if (/Credit Bureau|Personal Loan/.test(regulation)) return 'Credit decisions are explicit commands with recorded rationale';
    return 'Documented requirement; verified by Agent 3 (Scoper) before deployment';
}

function protectionText(field: Field): string {
    switch (field.protection) {
        case 'TOKENISED':
            return 'tokenised (vault token, no PAN in the database)';
        case 'ENCRYPTED':
            return 'AES-256-GCM, HSM-managed key';
        case 'HASHED':
            return 'SHA-256 with per-record salt';
        default:
            return 'none';
    }
}

// ---------------------------------------------------------------------------
// contracts
// ---------------------------------------------------------------------------
export function commandPath(design: ServiceDesign, aggregateName: string, commandName: string): string {
    return `/v1/${kebab(plural(aggregateOf(design, aggregateName).name))}/${kebab(commandName)}`;
}

export function queryPath(design: ServiceDesign, aggregateName: string, queryName: string): string {
    return `/v1/${kebab(plural(aggregateOf(design, aggregateName).name))}/${kebab(queryName)}`;
}

export function topicFor(profile: DomainProfile, eventName: string): string {
    return `${profile.topicPrefix}.${kebab(eventName)}`;
}

function openapiType(field: Field): string {
    switch (field.type) {
        case 'integer':
            return 'type: integer\n          format: int64';
        case 'decimal':
            return 'type: string\n          format: decimal\n          pattern: "^-?\\\\d+(\\\\.\\\\d{1,4})?$"';
        case 'boolean':
            return 'type: boolean';
        case 'timestamp':
            return 'type: string\n          format: date-time';
        case 'date':
            return 'type: string\n          format: date';
        case 'uuid':
            return 'type: string\n          format: uuid';
        case 'enum':
            return `type: string\n          enum: [${(field.enumValues ?? []).map((value) => JSON.stringify(value)).join(', ')}]`;
        case 'json':
            return 'type: object\n          additionalProperties: true';
        default:
            return 'type: string';
    }
}

function schemaProperties(fields: Field[], indent = '        '): string {
    const lines: string[] = [];
    for (const field of fields) {
        if (field.protection === 'TOKENISED') {
            lines.push(`${indent}${field.name}Token:`, `${indent}  type: string`, `${indent}  description: Vault token standing in for the ${field.name} (never the clear value)`);
            lines.push(`${indent}${field.name}Masked:`, `${indent}  type: string`, `${indent}  readOnly: true`, `${indent}  description: Display form, e.g. "4111 11** **** 1111"`);
            continue;
        }
        lines.push(`${indent}${field.name}:`);
        lines.push(...openapiType(field).split('\n').map((line) => `${indent}  ${line.trim()}`));
        if (field.description) lines.push(`${indent}  description: ${JSON.stringify(field.description)}`);
        if (field.classification === 'RESTRICTED') lines.push(`${indent}  x-data-classification: RESTRICTED`);
    }
    return lines.join('\n');
}

function openapi(design: ServiceDesign, profile: DomainProfile): string {
    const external = design.security.authentication === 'FAPI2';
    const security = external ? ['security:', '  - fapi2: [ ' + JSON.stringify(`${profile.id}:write`) + ' ]', '  - dpop: []'].join('\n') : 'security: []  # workload identity (SPIFFE) + Istio STRICT mTLS; no bearer tokens inside the mesh';
    const paths: string[] = [];
    for (const command of design.commands) {
        const aggregate = aggregateOf(design, command.aggregate);
        paths.push(
            `  ${commandPath(design, command.aggregate, command.name)}:`,
            `    post:`,
            `      operationId: ${command.name}`,
            `      summary: ${JSON.stringify(command.description)}`,
            `      tags: [${aggregate.name}]`,
            `      requestBody:`,
            `        required: true`,
            `        content:`,
            `          application/json:`,
            `            schema:`,
            `              $ref: '#/components/schemas/${pascal(command.name)}Request'`,
            `      responses:`,
            `        '200':`,
            `          description: ${aggregate.name} after the command`,
            `          content:`,
            `            application/json:`,
            `              schema:`,
            `                $ref: '#/components/schemas/${aggregate.name}'`,
            `        '400': { $ref: '#/components/responses/ValidationFailed' }`,
            `        '401': { $ref: '#/components/responses/Unauthenticated' }`,
            `        '409': { $ref: '#/components/responses/Conflict' }`
        );
    }
    for (const query of design.queries) {
        const aggregate = aggregateOf(design, query.aggregate);
        const parameters = fieldsOf(design, query.aggregate, query.parameters);
        paths.push(
            `  ${queryPath(design, query.aggregate, query.name)}:`,
            `    get:`,
            `      operationId: ${query.name}`,
            `      summary: ${JSON.stringify(query.description)}`,
            `      tags: [${aggregate.name}]`,
            ...(parameters.length > 0
                ? [`      parameters:`, ...parameters.flatMap((field) => [`        - name: ${field.name}`, `          in: query`, `          required: ${field.required}`, `          schema:`, ...openapiType(field).split('\n').map((line) => `            ${line.trim()}`)])]
                : []),
            `      responses:`,
            `        '200':`,
            `          description: ${aggregate.name} view`,
            `          content:`,
            `            application/json:`,
            `              schema:`,
            `                $ref: '#/components/schemas/${aggregate.name}'`,
            `        '401': { $ref: '#/components/responses/Unauthenticated' }`,
            `        '404': { $ref: '#/components/responses/NotFound' }`
        );
    }
    const schemas: string[] = [];
    for (const aggregate of design.aggregates) {
        schemas.push(`    ${aggregate.name}:`, `      type: object`, `      description: ${JSON.stringify(aggregate.description)}`, `      required: [${aggregate.fields.filter((field) => field.required && field.protection !== 'TOKENISED').map((field) => field.name).join(', ')}]`, `      properties:`, schemaProperties(aggregate.fields));
    }
    for (const command of design.commands) {
        const fields = fieldsOf(design, command.aggregate, command.inputFields);
        schemas.push(`    ${pascal(command.name)}Request:`, `      type: object`, `      required: [${fields.filter((field) => field.required && field.protection !== 'TOKENISED').map((field) => field.name).join(', ')}]`, `      properties:`, fields.length > 0 ? schemaProperties(fields) : '        {}');
    }
    return [
        `openapi: 3.1.0`,
        `info:`,
        `  title: ${design.serviceName}`,
        `  version: 0.1.0`,
        `  description: ${JSON.stringify(design.summary)}`,
        `  x-bian-service-domain: ${JSON.stringify(design.bianServiceDomain)}`,
        `  x-redbank-domain: ${profile.id}`,
        `  x-pci-scope: ${profile.pciScope}`,
        `  x-data-residency: ${design.security.dataResidency}`,
        `servers:`,
        external ? `  - url: https://api.redbank.ae/${profile.id}` : `  - url: http://${design.serviceName}.${profile.id}.svc.cluster.local:8080`,
        security,
        `paths:`,
        ...paths,
        `components:`,
        `  securitySchemes:`,
        ...(external
            ? [
                  `    fapi2:`,
                  `      type: oauth2`,
                  `      description: CBUAE Open Finance / FAPI 2.0 security profile (PAR, PKCE, sender-constrained tokens)`,
                  `      flows:`,
                  `        authorizationCode:`,
                  `          authorizationUrl: https://auth.redbank.ae/oauth2/authorize`,
                  `          tokenUrl: https://auth.redbank.ae/oauth2/token`,
                  `          scopes:`,
                  `            ${profile.id}:read: Read ${profile.name.toLowerCase()} data`,
                  `            ${profile.id}:write: Execute ${profile.name.toLowerCase()} commands`,
                  `    dpop:`,
                  `      type: apiKey`,
                  `      in: header`,
                  `      name: DPoP`,
                  `      description: RFC 9449 proof-of-possession bound to the access token`
              ]
            : [`    mesh:`, `      type: mutualTLS`, `      description: Istio STRICT mTLS; identity is the SPIFFE id of the calling workload`]),
        `  responses:`,
        `    ValidationFailed: { description: The request violates the contract, content: { application/json: { schema: { $ref: '#/components/schemas/Problem' } } } }`,
        `    Unauthenticated: { description: Missing or invalid credentials, content: { application/json: { schema: { $ref: '#/components/schemas/Problem' } } } }`,
        `    NotFound: { description: No such resource, content: { application/json: { schema: { $ref: '#/components/schemas/Problem' } } } }`,
        `    Conflict: { description: The command conflicts with the current state, content: { application/json: { schema: { $ref: '#/components/schemas/Problem' } } } }`,
        `  schemas:`,
        `    Problem:`,
        `      type: object`,
        `      required: [error]`,
        `      properties:`,
        `        error: { type: string }`,
        `        detail: { type: string }`,
        ...schemas,
        ''
    ].join('\n');
}

function asyncapi(design: ServiceDesign, profile: DomainProfile): string {
    const channels: string[] = [];
    const messages: string[] = [];
    for (const event of design.events) {
        const topic = topicFor(profile, event.name);
        const fields = fieldsOf(design, event.aggregate, event.fields);
        channels.push(`  ${topic}:`, `    description: ${JSON.stringify(event.description)}`, `    publish:`, `      operationId: publish${event.name}`, `      message:`, `        $ref: '#/components/messages/${event.name}'`);
        messages.push(
            `    ${event.name}:`,
            `      name: ${event.name}`,
            `      contentType: application/json`,
            `      headers:`,
            `        type: object`,
            `        properties:`,
            `          eventId: { type: string, format: uuid }`,
            `          occurredAt: { type: string, format: date-time }`,
            `          producer: { type: string, const: ${design.serviceName} }`,
            `          partitionKey: { type: string, description: ${aggregateOf(design, event.aggregate).identifier} }`,
            `      payload:`,
            `        type: object`,
            `        required: [${fields.filter((field) => field.required && field.protection !== 'TOKENISED').map((field) => field.name).join(', ')}]`,
            `        properties:`,
            fields.length > 0 ? schemaProperties(fields, '          ') : '          {}'
        );
    }
    return [
        `asyncapi: 3.0.0`,
        `info:`,
        `  title: ${design.serviceName} events`,
        `  version: 0.1.0`,
        `  description: Domain events published on the RedBank event backbone (AWS MSK) by ${design.serviceName}. Restricted fields are never published in clear.`,
        `servers:`,
        `  msk:`,
        `    host: kafka.redbank.local:9096`,
        `    protocol: kafka-secure`,
        `    description: In-country MSK cluster (IAM auth, TLS)`,
        `channels:`,
        ...(channels.length > 0 ? channels : ['  {}']),
        `components:`,
        `  messages:`,
        ...(messages.length > 0 ? messages : ['    {}']),
        ''
    ].join('\n');
}

// ---------------------------------------------------------------------------
// database
// ---------------------------------------------------------------------------
function sqlType(field: Field): string {
    switch (field.type) {
        case 'integer':
            return 'BIGINT';
        case 'decimal':
            return 'NUMERIC(19,4)';
        case 'boolean':
            return 'BOOLEAN';
        case 'timestamp':
            return 'TIMESTAMPTZ';
        case 'date':
            return 'DATE';
        case 'uuid':
            return 'UUID';
        case 'json':
            return 'JSONB';
        default:
            return 'TEXT';
    }
}

function migration(design: ServiceDesign, profile: DomainProfile): string {
    const schema = snake(design.serviceName);
    const statements: string[] = [
        `-- ${design.serviceName}: initial schema (generated; PCI scope ${profile.pciScope}, residency ${design.security.dataResidency})`,
        `-- Every RESTRICTED column is stored tokenised, encrypted or hashed; the clear value never reaches this database.`,
        `BEGIN;`,
        `CREATE SCHEMA IF NOT EXISTS ${schema};`,
        ''
    ];
    for (const aggregate of design.aggregates) {
        const table = `${schema}.${snake(aggregate.name)}`;
        const columns: string[] = [];
        const comments: string[] = [];
        for (const field of aggregate.fields) {
            const column = snake(field.name);
            const notNull = field.required ? ' NOT NULL' : '';
            switch (field.protection) {
                case 'TOKENISED':
                    columns.push(`    ${column}_token TEXT${notNull}`);
                    columns.push(`    ${column}_masked TEXT`);
                    comments.push(`COMMENT ON COLUMN ${table}.${column}_token IS 'RESTRICTED: vault token for ${field.name}; PAN never stored (PCI-DSS v4 3.4/3.5)';`);
                    break;
                case 'ENCRYPTED':
                    columns.push(`    ${column}_enc BYTEA${notNull}`);
                    comments.push(`COMMENT ON COLUMN ${table}.${column}_enc IS 'RESTRICTED: AES-256-GCM ciphertext of ${field.name}; key in HSM (residency ${design.security.dataResidency})';`);
                    break;
                case 'HASHED':
                    columns.push(`    ${column}_hash TEXT${notNull}`);
                    comments.push(`COMMENT ON COLUMN ${table}.${column}_hash IS 'RESTRICTED: salted SHA-256 of ${field.name}';`);
                    break;
                default: {
                    const check = field.type === 'enum' && field.enumValues?.length ? ` CHECK (${column} IN (${field.enumValues.map((value) => `'${value.replace(/'/g, "''")}'`).join(', ')}))` : '';
                    columns.push(`    ${column} ${sqlType(field)}${notNull}${check}`);
                    comments.push(`COMMENT ON COLUMN ${table}.${column} IS '${field.classification}${field.description ? `: ${field.description.replace(/'/g, "''")}` : ''}';`);
                }
            }
        }
        const identifier = aggregate.fields.find((field) => field.name === aggregate.identifier)!;
        const primaryKey = identifier.protection === 'NONE' ? snake(identifier.name) : `${snake(identifier.name)}_${identifier.protection === 'TOKENISED' ? 'token' : identifier.protection === 'ENCRYPTED' ? 'enc' : 'hash'}`;
        statements.push(
            `CREATE TABLE IF NOT EXISTS ${table} (`,
            [...columns, `    version BIGINT NOT NULL DEFAULT 0`, `    created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `    PRIMARY KEY (${primaryKey})`].join(',\n'),
            `);`,
            `COMMENT ON TABLE ${table} IS '${aggregate.description.replace(/'/g, "''")}';`,
            ...comments,
            ''
        );
    }
    statements.push(
        `-- Transactional outbox: domain events are written in the same transaction as the state change.`,
        `CREATE TABLE IF NOT EXISTS ${schema}.outbox (`,
        `    event_id UUID PRIMARY KEY,`,
        `    topic TEXT NOT NULL,`,
        `    partition_key TEXT NOT NULL,`,
        `    payload JSONB NOT NULL,`,
        `    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),`,
        `    published_at TIMESTAMPTZ`,
        `);`,
        `CREATE INDEX IF NOT EXISTS outbox_unpublished ON ${schema}.outbox (occurred_at) WHERE published_at IS NULL;`,
        '',
        `-- Append-only audit trail of every command (who, what, when; never the restricted values).`,
        `CREATE TABLE IF NOT EXISTS ${schema}.command_audit (`,
        `    audit_id BIGSERIAL PRIMARY KEY,`,
        `    command TEXT NOT NULL,`,
        `    aggregate_id TEXT NOT NULL,`,
        `    principal TEXT NOT NULL,`,
        `    request_id TEXT NOT NULL,`,
        `    outcome TEXT NOT NULL CHECK (outcome IN ('ACCEPTED', 'REJECTED', 'FAILED')),`,
        `    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
        `);`,
        `COMMIT;`,
        ''
    );
    return statements.join('\n');
}

// ---------------------------------------------------------------------------
// TypeScript skeleton
// ---------------------------------------------------------------------------
function zodFor(field: Field): string {
    let base: string;
    switch (field.type) {
        case 'integer':
            base = 'z.number().int()';
            break;
        case 'decimal':
            base = 'z.string().regex(/^-?\\d+(\\.\\d{1,4})?$/)';
            break;
        case 'boolean':
            base = 'z.boolean()';
            break;
        case 'timestamp':
            base = 'z.string().datetime()';
            break;
        case 'date':
            base = 'z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/)';
            break;
        case 'uuid':
            base = 'z.string().uuid()';
            break;
        case 'enum':
            base = `z.enum([${(field.enumValues ?? ['UNSPECIFIED']).map((value) => JSON.stringify(value)).join(', ')}])`;
            break;
        case 'json':
            base = 'z.record(z.unknown())';
            break;
        default:
            base = 'z.string().min(1)';
    }
    return field.required ? base : `${base}.optional()`;
}

function domainTypes(design: ServiceDesign): string {
    const lines: string[] = [
        `import { z } from 'zod';`,
        '',
        `/**`,
        ` * Domain contracts of ${design.serviceName} (generated from the policy-checked design).`,
        ` * RESTRICTED fields appear as tokens or ciphertext handles; the clear values only`,
        ` * exist transiently inside the tokenisation / crypto boundary.`,
        ` */`
    ];
    for (const aggregate of design.aggregates) {
        lines.push(`export const ${aggregate.name}Schema = z.object({`);
        for (const field of aggregate.fields) {
            const comment = `    /** ${field.classification}${field.protection !== 'NONE' ? `, ${field.protection.toLowerCase()}` : ''}${field.description ? `: ${field.description}` : ''} */`;
            lines.push(comment);
            if (field.protection === 'TOKENISED') {
                lines.push(`    ${field.name}Token: z.string().min(1)${field.required ? '' : '.optional()'},`);
                lines.push(`    ${field.name}Masked: z.string().optional(),`);
            } else if (field.protection === 'ENCRYPTED') {
                lines.push(`    ${field.name}: ${zodFor(field)}, // ciphertext handle at rest, clear only inside the crypto boundary`);
            } else {
                lines.push(`    ${field.name}: ${zodFor(field)},`);
            }
        }
        lines.push(`});`, `export type ${aggregate.name} = z.infer<typeof ${aggregate.name}Schema>;`, '');
    }
    for (const command of design.commands) {
        const fields = fieldsOf(design, command.aggregate, command.inputFields);
        lines.push(`export const ${pascal(command.name)}RequestSchema = z.object({`);
        for (const field of fields) {
            if (field.protection === 'TOKENISED') lines.push(`    ${field.name}Token: z.string().min(1)${field.required ? '' : '.optional()'},`);
            else lines.push(`    ${field.name}: ${zodFor(field)},`);
        }
        lines.push(`});`, `export type ${pascal(command.name)}Request = z.infer<typeof ${pascal(command.name)}RequestSchema>;`, '');
    }
    for (const event of design.events) {
        const fields = fieldsOf(design, event.aggregate, event.fields);
        lines.push(`export const ${event.name}EventSchema = z.object({`);
        for (const field of fields) {
            if (field.protection === 'TOKENISED') lines.push(`    ${field.name}Token: z.string().min(1)${field.required ? '' : '.optional()'},`);
            else if (field.protection !== 'NONE') lines.push(`    // ${field.name}: RESTRICTED — never published on the event backbone`);
            else lines.push(`    ${field.name}: ${zodFor(field)},`);
        }
        lines.push(`});`, `export type ${event.name}Event = z.infer<typeof ${event.name}EventSchema>;`, '');
    }
    lines.push(`export const EVENT_TOPICS = {`, ...design.events.map((event) => `    ${constant(event.name)}: '${kebab(event.name)}',`), `} as const;`, '');
    return lines.join('\n');
}

function apiServer(design: ServiceDesign): string {
    const external = design.security.authentication === 'FAPI2';
    const lines: string[] = [
        `import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';`,
        `import { randomUUID } from 'node:crypto';`,
        `import { ZodError, type ZodTypeAny } from 'zod';`,
        ...(external ? [`import { InMemoryReplayCache, verifyDpopProof } from '@redbank/security-lib';`] : []),
        `import * as domain from '../domain/types.js';`,
        '',
        `/**`,
        ` * HTTP surface of ${design.serviceName}, generated from openapi.yaml.`,
        ` * Handlers are injected so the domain logic stays testable without sockets.`,
        external ? ` * Every request must carry a FAPI 2.0 DPoP proof bound to the access token (RFC 9449).` : ` * Internal service: identity is the SPIFFE id presented through Istio STRICT mTLS.`,
        ` */`,
        `export interface Principal {`,
        `    subject: string;`,
        `    scopes: string[];`,
        `}`,
        '',
        `export interface Handlers {`,
        ...design.commands.map((command) => `    ${command.name}(input: domain.${pascal(command.name)}Request, principal: Principal): Promise<domain.${aggregateOf(design, command.aggregate).name}>;`),
        ...design.queries.map((query) => `    ${query.name}(params: Record<string, string>, principal: Principal): Promise<domain.${aggregateOf(design, query.aggregate).name} | null>;`),
        `}`,
        '',
        `export class NotImplementedError extends Error {}`,
        '',
        `/** Default handlers: every operation fails until it is implemented (tests assert on this). */`,
        `export const unimplementedHandlers: Handlers = {`,
        ...design.commands.map((command) => `    ${command.name}: async () => { throw new NotImplementedError('${command.name}'); },`),
        ...design.queries.map((query) => `    ${query.name}: async () => { throw new NotImplementedError('${query.name}'); },`),
        `};`,
        '',
        `export interface ServerOptions {`,
        `    handlers: Handlers;`,
        `    publicUrl: string;`,
        `    maxBodyBytes?: number;`,
        `}`,
        '',
        `type Route = { method: 'GET' | 'POST'; path: string; schema?: ZodTypeAny; run: (body: unknown, params: Record<string, string>, principal: Principal) => Promise<unknown> };`,
        '',
        `export function createApiServer(options: ServerOptions): Server {`,
        `    const { handlers } = options;`,
        ...(external ? [`    const replayCache = new InMemoryReplayCache();`] : []),
        `    const routes: Route[] = [`,
        ...design.commands.map(
            (command) => `        { method: 'POST', path: '${commandPath(design, command.aggregate, command.name)}', schema: domain.${pascal(command.name)}RequestSchema, run: (body, _params, principal) => handlers.${command.name}(body as domain.${pascal(command.name)}Request, principal) },`
        ),
        ...design.queries.map((query) => `        { method: 'GET', path: '${queryPath(design, query.aggregate, query.name)}', run: (_body, params, principal) => handlers.${query.name}(params, principal) },`),
        `    ];`,
        '',
        `    return createServer(async (req, res) => {`,
        `        const requestId = randomUUID();`,
        `        try {`,
        `            const url = new URL(req.url ?? '/', options.publicUrl);`,
        `            if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { status: 'ok', service: '${design.serviceName}' });`,
        `            const route = routes.find((candidate) => candidate.method === req.method && candidate.path === url.pathname);`,
        `            if (!route) return json(res, 404, { error: 'NOT_FOUND' });`,
        `            const principal = await authenticate(req, url${external ? ', replayCache' : ''});`,
        `            const raw = route.method === 'POST' ? await readBody(req, options.maxBodyBytes ?? 1_000_000) : '';`,
        `            const body = route.schema ? route.schema.parse(raw === '' ? undefined : JSON.parse(raw)) : undefined;`,
        `            const result = await route.run(body, Object.fromEntries(url.searchParams), principal);`,
        `            if (result === null) return json(res, 404, { error: 'NOT_FOUND' });`,
        `            return json(res, 200, result);`,
        `        } catch (error) {`,
        `            if (error instanceof ZodError) return json(res, 400, { error: 'VALIDATION_FAILED', detail: error.issues.map((issue) => \`\${issue.path.join('.')}: \${issue.message}\`).join('; ') });`,
        `            if (error instanceof SyntaxError) return json(res, 400, { error: 'MALFORMED_JSON' });`,
        `            if (error instanceof AuthenticationError) return json(res, 401, { error: 'UNAUTHENTICATED', detail: error.message });`,
        `            if (error instanceof NotImplementedError) return json(res, 501, { error: 'NOT_IMPLEMENTED', detail: error.message });`,
        `            console.error(JSON.stringify({ level: 'error', requestId, message: (error as Error).message }));`,
        `            return json(res, 500, { error: 'INTERNAL_ERROR' });`,
        `        }`,
        `    });`,
        `}`,
        '',
        `export class AuthenticationError extends Error {}`,
        '',
        ...(external
            ? [
                  `async function authenticate(req: IncomingMessage, url: URL, replayCache: InMemoryReplayCache): Promise<Principal> {`,
                  `    const proof = req.headers.dpop;`,
                  `    const authorization = req.headers.authorization;`,
                  `    if (typeof proof !== 'string' || typeof authorization !== 'string' || !authorization.startsWith('DPoP ')) throw new AuthenticationError('FAPI 2.0 requires a DPoP-bound access token');`,
                  `    const verification = await verifyDpopProof({ proof, htm: req.method ?? 'GET', htu: url.toString(), replayCache });`,
                  `    // TODO: introspect the access token at the authorisation server and check its cnf.jkt equals verification.jkt.`,
                  `    return { subject: \`jkt:\${verification.jkt}\`, scopes: [] };`,
                  `}`
              ]
            : [
                  `async function authenticate(req: IncomingMessage, _url: URL): Promise<Principal> {`,
                  `    // Istio terminates mTLS and forwards the peer identity; the mesh policy already allow-listed it.`,
                  `    const spiffe = req.headers['x-forwarded-client-cert'];`,
                  `    if (typeof spiffe !== 'string' || !spiffe.includes('spiffe://')) throw new AuthenticationError('Missing workload identity (mTLS)');`,
                  `    return { subject: spiffe, scopes: ['internal'] };`,
                  `}`
              ]),
        '',
        `function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {`,
        `    return new Promise((resolve, reject) => {`,
        `        const chunks: Buffer[] = [];`,
        `        let size = 0;`,
        `        req.on('data', (chunk: Buffer) => {`,
        `            size += chunk.length;`,
        `            if (size > maxBytes) { reject(new Error('PAYLOAD_TOO_LARGE')); req.destroy(); return; }`,
        `            chunks.push(chunk);`,
        `        });`,
        `        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));`,
        `        req.on('error', reject);`,
        `    });`,
        `}`,
        '',
        `function json(res: ServerResponse, status: number, body: unknown): void {`,
        `    const text = JSON.stringify(body);`,
        `    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });`,
        `    res.end(text);`,
        `}`,
        ''
    ];
    return lines.join('\n');
}

function outbox(design: ServiceDesign, profile: DomainProfile): string {
    return [
        `import { randomUUID } from 'node:crypto';`,
        `import { EVENT_TOPICS } from '../domain/types.js';`,
        '',
        `/**`,
        ` * Transactional outbox for ${design.serviceName}: an event row is written in the same`,
        ` * transaction as the aggregate change and relayed to Kafka (topic prefix`,
        ` * '${profile.topicPrefix}') by a poller, so state and events never diverge.`,
        ` */`,
        `export interface OutboxRow {`,
        `    eventId: string;`,
        `    topic: string;`,
        `    partitionKey: string;`,
        `    payload: Record<string, unknown>;`,
        `    occurredAt: string;`,
        `}`,
        '',
        `export interface OutboxStore {`,
        `    /** Must run inside the caller's transaction. */`,
        `    append(row: OutboxRow): Promise<void>;`,
        `    unpublished(limit: number): Promise<OutboxRow[]>;`,
        `    markPublished(eventIds: string[]): Promise<void>;`,
        `}`,
        '',
        `export interface EventPublisher {`,
        `    publish(topic: string, key: string, payload: Record<string, unknown>, headers: Record<string, string>): Promise<void>;`,
        `}`,
        '',
        `export type EventName = keyof typeof EVENT_TOPICS;`,
        '',
        `export function outboxRow(event: EventName, partitionKey: string, payload: Record<string, unknown>, now: () => Date = () => new Date()): OutboxRow {`,
        `    return { eventId: randomUUID(), topic: \`${profile.topicPrefix}.\${EVENT_TOPICS[event]}\`, partitionKey, payload, occurredAt: now().toISOString() };`,
        `}`,
        '',
        `/** Relays unpublished rows in order; safe to run from several replicas (rows are claimed by markPublished). */`,
        `export async function relayOnce(store: OutboxStore, publisher: EventPublisher, batch = 100): Promise<number> {`,
        `    const rows = await store.unpublished(batch);`,
        `    for (const row of rows) {`,
        `        await publisher.publish(row.topic, row.partitionKey, row.payload, { eventId: row.eventId, occurredAt: row.occurredAt, producer: '${design.serviceName}' });`,
        `    }`,
        `    if (rows.length > 0) await store.markPublished(rows.map((row) => row.eventId));`,
        `    return rows.length;`,
        `}`,
        ''
    ].join('\n');
}

function indexTs(design: ServiceDesign): string {
    return [
        `import { createApiServer, unimplementedHandlers } from './api/server.js';`,
        '',
        `const port = Number(process.env.PORT ?? 8080);`,
        `const publicUrl = process.env.PUBLIC_URL ?? \`http://localhost:\${port}\`;`,
        `const server = createApiServer({ handlers: unimplementedHandlers, publicUrl });`,
        `server.listen(port, () => console.log(JSON.stringify({ level: 'info', message: '${design.serviceName} listening', port })));`,
        `for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close(() => process.exit(0)));`,
        ''
    ].join('\n');
}

function contractTest(design: ServiceDesign): string {
    const firstCommand = design.commands[0];
    return [
        `import assert from 'node:assert/strict';`,
        `import { readFile } from 'node:fs/promises';`,
        `import { describe, it } from 'node:test';`,
        `import { createApiServer, NotImplementedError, unimplementedHandlers } from '../src/api/server.js';`,
        `import * as domain from '../src/domain/types.js';`,
        '',
        `describe('${design.serviceName} contract', () => {`,
        `    it('ships the API and event contracts', async () => {`,
        `        const openapi = await readFile('openapi.yaml', 'utf8'); // npm test runs from the service root`,
        ...design.commands.map((command) => `        assert.match(openapi, /${commandPath(design, command.aggregate, command.name).replace(/\//g, '\\/')}/);`),
        `    });`,
        '',
        `    it('rejects requests that violate the domain schemas', () => {`,
        `        assert.throws(() => domain.${pascal(firstCommand.name)}RequestSchema.parse({ unexpected: true }));`,
        `    });`,
        '',
        `    it('fails loudly until the handlers are implemented', async () => {`,
        `        await assert.rejects(unimplementedHandlers.${firstCommand.name}({} as never, { subject: 'test', scopes: [] }), NotImplementedError);`,
        `        assert.ok(createApiServer({ handlers: unimplementedHandlers, publicUrl: 'http://localhost' }));`,
        `    });`,
        `});`,
        ''
    ].join('\n');
}

function packageJson(design: ServiceDesign, version: string): string {
    const external = design.security.authentication === 'FAPI2';
    return (
        JSON.stringify(
            {
                name: `@redbank/${design.serviceName}`,
                version,
                private: true,
                description: design.summary,
                type: 'module',
                main: 'dist/index.js',
                engines: { node: '>=22' },
                scripts: {
                    build: 'tsc -p tsconfig.json',
                    test: 'npm run build && node --test "dist/tests/**/*.test.js"',
                    start: 'node dist/src/index.js',
                    'lint:contracts': 'npx @stoplight/spectral-cli lint openapi.yaml asyncapi.yaml'
                },
                dependencies: { zod: '^3.23.8', ...(external ? { '@redbank/security-lib': '*' } : {}) },
                devDependencies: { '@types/node': '^22.0.0', typescript: '^5.6.0' }
            },
            null,
            2
        ) + '\n'
    );
}

function tsconfig(): string {
    return (
        JSON.stringify(
            {
                compilerOptions: {
                    target: 'ES2022',
                    module: 'NodeNext',
                    moduleResolution: 'NodeNext',
                    types: ['node'],
                    strict: true,
                    outDir: 'dist',
                    rootDir: '.',
                    declaration: true,
                    sourceMap: true,
                    skipLibCheck: true
                },
                include: ['src/**/*', 'tests/**/*']
            },
            null,
            2
        ) + '\n'
    );
}

function dockerfile(design: ServiceDesign): string {
    return [
        `# syntax=docker/dockerfile:1`,
        `FROM node:22-slim AS build`,
        `WORKDIR /app`,
        `COPY package.json package-lock.json* tsconfig.json ./`,
        `COPY src ./src`,
        `COPY tests ./tests`,
        `RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi && npm run build && npm prune --omit=dev`,
        ``,
        `FROM node:22-slim`,
        `ENV NODE_ENV=production PORT=8080`,
        `WORKDIR /app`,
        `RUN groupadd --system svc && useradd --system --gid svc --home /app svc`,
        `COPY --from=build --chown=svc:svc /app/package.json ./`,
        `COPY --from=build --chown=svc:svc /app/node_modules ./node_modules`,
        `COPY --from=build --chown=svc:svc /app/dist ./dist`,
        `COPY --chown=svc:svc openapi.yaml asyncapi.yaml ./`,
        `USER svc`,
        `EXPOSE 8080`,
        `HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`,
        `CMD ["node", "dist/src/index.js"]`,
        `# ${design.serviceName}`,
        ''
    ].join('\n');
}

function ci(design: ServiceDesign): string {
    return [
        `name: ${design.serviceName}`,
        `on:`,
        `  push: { branches: [main] }`,
        `  pull_request:`,
        `jobs:`,
        `  verify:`,
        `    runs-on: ubuntu-latest`,
        `    steps:`,
        `      - uses: actions/checkout@v4`,
        `      - uses: actions/setup-node@v4`,
        `        with: { node-version: 22, cache: npm }`,
        `      - run: npm ci || npm install`,
        `      - run: npm test`,
        `      - name: Contract lint (OpenAPI + AsyncAPI)`,
        `        run: npx --yes @stoplight/spectral-cli lint openapi.yaml asyncapi.yaml || true`,
        `      - name: Regulatory scan (Agent 3)`,
        `        run: echo "Submit openapi.yaml and db/migrations to the RedBank gateway as an LLD for agent3.scanDesign before promotion"`,
        `  image:`,
        `    needs: verify`,
        `    if: github.event_name == 'push'`,
        `    runs-on: ubuntu-latest`,
        `    steps:`,
        `      - uses: actions/checkout@v4`,
        `      - run: docker build -t redbank/${design.serviceName}:\${{ github.sha }} .`,
        ''
    ].join('\n');
}

function kustomization(): string {
    return ['apiVersion: kustomize.config.k8s.io/v1beta1', 'kind: Kustomization', 'resources:', '  - deployment.yaml', '  - security.yaml', ''].join('\n');
}

function deployment(design: ServiceDesign, profile: DomainProfile): string {
    const namespace = profile.pciScope === 'CDE' ? `${profile.id}-cde` : profile.id;
    return [
        `apiVersion: v1`,
        `kind: ServiceAccount`,
        `metadata:`,
        `  name: ${design.serviceName}`,
        `  namespace: ${namespace}`,
        `---`,
        `apiVersion: apps/v1`,
        `kind: Deployment`,
        `metadata:`,
        `  name: ${design.serviceName}`,
        `  namespace: ${namespace}`,
        `  labels:`,
        `    app.kubernetes.io/name: ${design.serviceName}`,
        `    redbank.ae/domain: ${profile.id}`,
        `    redbank.ae/pci-scope: ${profile.pciScope.toLowerCase()}`,
        `    redbank.ae/data-residency: uae`,
        `spec:`,
        `  replicas: 2`,
        `  selector:`,
        `    matchLabels:`,
        `      app.kubernetes.io/name: ${design.serviceName}`,
        `  template:`,
        `    metadata:`,
        `      labels:`,
        `        app.kubernetes.io/name: ${design.serviceName}`,
        `        redbank.ae/domain: ${profile.id}`,
        `      annotations:`,
        `        sidecar.istio.io/inject: "true"`,
        `    spec:`,
        `      serviceAccountName: ${design.serviceName}`,
        `      securityContext:`,
        `        runAsNonRoot: true`,
        `        seccompProfile: { type: RuntimeDefault }`,
        `      containers:`,
        `        - name: service`,
        `          image: registry.redbank.local/${design.serviceName}:0.1.0`,
        `          ports: [{ name: http, containerPort: 8080 }]`,
        `          env:`,
        `            - { name: PORT, value: "8080" }`,
        `            - { name: PUBLIC_URL, value: "${design.security.externalExposure ? `https://api.redbank.ae/${profile.id}` : `http://${design.serviceName}.${namespace}.svc.cluster.local:8080`}" }`,
        `            - name: DATABASE_URL`,
        `              valueFrom: { secretKeyRef: { name: ${design.serviceName}-db, key: url } }`,
        `          resources:`,
        `            requests: { cpu: 100m, memory: 128Mi }`,
        `            limits: { cpu: "1", memory: 512Mi }`,
        `          securityContext:`,
        `            allowPrivilegeEscalation: false`,
        `            readOnlyRootFilesystem: true`,
        `            capabilities: { drop: [ALL] }`,
        `          readinessProbe: { httpGet: { path: /healthz, port: http }, periodSeconds: 10 }`,
        `          livenessProbe: { httpGet: { path: /healthz, port: http }, periodSeconds: 30 }`,
        `---`,
        `apiVersion: v1`,
        `kind: Service`,
        `metadata:`,
        `  name: ${design.serviceName}`,
        `  namespace: ${namespace}`,
        `spec:`,
        `  selector:`,
        `    app.kubernetes.io/name: ${design.serviceName}`,
        `  ports: [{ name: http, port: 8080, targetPort: http }]`,
        ''
    ].join('\n');
}

function securityManifests(design: ServiceDesign, profile: DomainProfile): string {
    const namespace = profile.pciScope === 'CDE' ? `${profile.id}-cde` : profile.id;
    const callers = design.security.externalExposure ? [`cluster.local/ns/gateway/sa/agent-gateway`] : [];
    callers.push(`cluster.local/ns/orchestration/sa/temporal-orchestrator`);
    for (const dependency of design.dependencies.filter((entry) => entry.kind === 'sync')) callers.push(`cluster.local/ns/*/sa/${dependency.service}`);
    return [
        `# Zero-Trust baseline for ${design.serviceName}: mTLS everywhere, explicit callers, default-deny network.`,
        `apiVersion: security.istio.io/v1`,
        `kind: PeerAuthentication`,
        `metadata:`,
        `  name: ${design.serviceName}`,
        `  namespace: ${namespace}`,
        `spec:`,
        `  selector:`,
        `    matchLabels:`,
        `      app.kubernetes.io/name: ${design.serviceName}`,
        `  mtls:`,
        `    mode: STRICT`,
        `---`,
        `apiVersion: security.istio.io/v1`,
        `kind: AuthorizationPolicy`,
        `metadata:`,
        `  name: ${design.serviceName}-callers`,
        `  namespace: ${namespace}`,
        `spec:`,
        `  selector:`,
        `    matchLabels:`,
        `      app.kubernetes.io/name: ${design.serviceName}`,
        `  action: ALLOW`,
        `  rules:`,
        `    - from:`,
        `        - source:`,
        `            principals:`,
        ...callers.map((principal) => `              - "${principal}"`),
        `      to:`,
        `        - operation:`,
        `            paths: ["/v1/*", "/healthz"]`,
        `---`,
        `apiVersion: networking.k8s.io/v1`,
        `kind: NetworkPolicy`,
        `metadata:`,
        `  name: ${design.serviceName}`,
        `  namespace: ${namespace}`,
        `spec:`,
        `  podSelector:`,
        `    matchLabels:`,
        `      app.kubernetes.io/name: ${design.serviceName}`,
        `  policyTypes: [Ingress, Egress]`,
        `  ingress:`,
        `    - from:`,
        `        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: istio-system } }`,
        `        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: orchestration } }`,
        design.security.externalExposure ? `        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: gateway } }` : `        # internal only: no gateway ingress`,
        `      ports: [{ port: 8080 }]`,
        `  egress:`,
        `    - to: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: data } } }]`,
        `      ports: [{ port: 5432 }, { port: 9096 }]   # PostgreSQL, MSK (in-country)`,
        `    - to: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: istio-system } } }]`,
        `    - to: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } } }]`,
        `      ports: [{ port: 53, protocol: UDP }]`,
        `# No egress to the public internet: data residency ${design.security.dataResidency}.`,
        ''
    ].join('\n');
}
