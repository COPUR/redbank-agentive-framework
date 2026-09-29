/**
 * OpenAPI 3.1 description of the gateway, served at `GET /openapi.json`.
 *
 * Hand-maintained next to the handlers in `server.ts` (the Zod schemas there are the
 * runtime truth; `server.test.ts` checks that every registered route is documented).
 * Clients need it for SDK generation and the API catalogue; the security schemes
 * describe the two ways in: DPoP proofs (RFC 9449) and Slack-signed interactions.
 */
export interface OpenApiOptions {
    publicUrl: string;
    version: string;
    /** Requests per minute per client key (documented in the 429 response). */
    rateLimitPerMinute?: number;
    /** MIME types accepted for intent attachments. */
    attachmentTypes?: readonly string[];
    maxAttachments?: number;
    maxAttachmentBytes?: number;
}

export function buildOpenApiDocument(options: OpenApiOptions): Record<string, unknown> {
    const error = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
    const rateLimited = {
        description: `Rate limit exceeded${options.rateLimitPerMinute ? ` (${options.rateLimitPerMinute} requests per minute per client key)` : ''}. Honour \`Retry-After\`.`,
        headers: {
            'Retry-After': { schema: { type: 'integer' }, description: 'Seconds to wait before retrying.' },
            'X-RateLimit-Limit': { schema: { type: 'integer' } }
        },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
    };
    const dpop = [{ dpop: [] }];

    return {
        openapi: '3.1.0',
        info: {
            title: 'RedBank Agentive Framework — Cognitive Agent Gateway',
            version: options.version,
            description:
                'Zero-trust ingress to the agent fleet. Every intent is authenticated with a DPoP proof (RFC 9449), inspected by the prompt firewall and handed to the orchestrator as a durable workflow. ' +
                'Human decisions come back through the same gateway as Slack-signed interactions or DPoP-authenticated manual callbacks.',
            contact: { name: 'Platform Architecture' },
            license: { name: 'Proprietary' }
        },
        servers: [{ url: options.publicUrl }],
        tags: [
            { name: 'intents', description: 'Submitting work to the fleet' },
            { name: 'workflows', description: 'Reading the public projection of a workflow' },
            { name: 'approvals', description: 'Human-in-the-loop decisions' },
            { name: 'operations', description: 'Health, metrics and this document' }
        ],
        paths: {
            '/v1/intents': {
                post: {
                    tags: ['intents'],
                    summary: 'Submit an intent',
                    description:
                        'Authenticates the caller (DPoP proof bound to `POST` and this URL, key on the allow-list), runs the payload through the prompt firewall and starts the named workflow on the orchestrator. ' +
                        'Text attachments are inspected like the payload; images are passed to vision-capable agents only.',
                    operationId: 'submitIntent',
                    security: dpop,
                    requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/IntentRequest' } } } },
                    responses: {
                        '202': { description: 'Accepted and routed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/IntentAccepted' } } } },
                        '400': error('Malformed JSON or an envelope that fails validation (`INVALID_INTENT`, `INVALID_ATTACHMENT`).'),
                        '401': error('Missing, mis-bound, expired or replayed DPoP proof (`DPOP_REQUIRED`, `DPOP_INVALID`).'),
                        '403': error('Key not on the allow-list (`KEY_NOT_AUTHORIZED`) or payload rejected by the prompt firewall (`PAYLOAD_REJECTED`, with `category`).'),
                        '409': error('The orchestrator did not accept the intent (`NOT_ACCEPTED`), e.g. unknown workflow.'),
                        '413': error('Body larger than the configured limit.'),
                        '429': rateLimited
                    }
                }
            },
            '/v1/workflows/{id}': {
                get: {
                    tags: ['workflows'],
                    summary: 'Read a workflow',
                    description: 'The public projection of a workflow: status, current step, what it is waiting for, outputs. Never internal state or prompts.',
                    operationId: 'getWorkflow',
                    security: dpop,
                    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,256}$' } }],
                    responses: {
                        '200': { description: 'The workflow view.', content: { 'application/json': { schema: { $ref: '#/components/schemas/WorkflowView' } } } },
                        '401': error('Missing or invalid DPoP proof.'),
                        '403': error('Key not on the allow-list.'),
                        '404': error('Unknown workflow, or no orchestrator connected (`WORKFLOW_NOT_FOUND`).'),
                        '429': rateLimited
                    }
                }
            },
            '/v1/approvals/{requestId}': {
                post: {
                    tags: ['approvals'],
                    summary: 'Deliver a human decision',
                    description:
                        'Two channels: a Slack interaction (`X-Slack-Signature` + `X-Slack-Request-Timestamp` over the raw form body, approver = the Slack user) or a DPoP-authenticated JSON decision (approver = the key thumbprint). ' +
                        'Authentication always precedes the lookup of the pending approval, so the endpoint never reveals whether an id is pending to an unauthenticated caller.',
                    operationId: 'deliverApproval',
                    security: [{ dpop: [] }, { slackSignature: [] }],
                    parameters: [{ name: 'requestId', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,256}$' } }],
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': { schema: { $ref: '#/components/schemas/ManualApproval' } },
                            'application/x-www-form-urlencoded': { schema: { type: 'object', properties: { payload: { type: 'string', description: 'Slack interaction payload (JSON).' } }, required: ['payload'] } }
                        }
                    },
                    responses: {
                        '200': { description: 'Decision recorded and delivered to the waiting workflow.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApprovalResult' } } } },
                        '400': error('Decision body invalid (`INVALID_DECISION`) or Slack payload for another request (`APPROVAL_MISMATCH`).'),
                        '401': error('Slack signature invalid or stale, or DPoP proof missing/invalid.'),
                        '403': error('Manual approvals need an allow-listed key in live mode (`MANUAL_APPROVAL_NOT_AUTHORIZED`).'),
                        '404': error('No such approval is pending (`UNKNOWN_APPROVAL`).'),
                        '409': error('The approval was already decided (`ALREADY_DECIDED`).'),
                        '429': rateLimited
                    }
                }
            },
            '/healthz': {
                get: {
                    tags: ['operations'],
                    summary: 'Liveness and adapter summary',
                    operationId: 'health',
                    responses: { '200': { description: 'The gateway is up; the body names the mode, adapters and version.', content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string', const: 'ok' } }, additionalProperties: { type: 'string' } } } } } }
                }
            },
            '/metrics': {
                get: {
                    tags: ['operations'],
                    summary: 'Prometheus metrics',
                    operationId: 'metrics',
                    responses: { '200': { description: 'Text exposition format.', content: { 'text/plain': { schema: { type: 'string' } } } } }
                }
            },
            '/openapi.json': {
                get: {
                    tags: ['operations'],
                    summary: 'This document',
                    operationId: 'openapi',
                    responses: { '200': { description: 'OpenAPI 3.1 document.', content: { 'application/json': { schema: { type: 'object' } } } } }
                }
            }
        },
        components: {
            securitySchemes: {
                dpop: {
                    type: 'apiKey',
                    in: 'header',
                    name: 'DPoP',
                    description:
                        'RFC 9449 proof-of-possession JWT (`typ: dpop+jwt`, ES256 or EdDSA, `jwk` in the header; claims `htm`, `htu`, `iat`, `jti`). ' +
                        'The `htu` must equal the public URL of the endpoint, each `jti` is accepted once, and the key thumbprint (RFC 7638) must be on the allow-list (`GATEWAY_ALLOWED_JKTS`).'
                },
                slackSignature: {
                    type: 'apiKey',
                    in: 'header',
                    name: 'X-Slack-Signature',
                    description: 'Slack request signing (`v0=` HMAC-SHA256 over `v0:<timestamp>:<raw body>`); `X-Slack-Request-Timestamp` must be within five minutes.'
                }
            },
            schemas: {
                IntentRequest: {
                    type: 'object',
                    required: ['intent', 'payload'],
                    properties: {
                        intent: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$', maxLength: 200, description: 'Workflow to start, e.g. `Provision_Sovereign_Ledger`, `Develop_Domain_Microservice`, `Develop_Estate`.' },
                        payload: { description: 'Workflow input: free text or the structured intent the workflow expects. Inspected by the prompt firewall as text.' },
                        subject: { type: 'string', maxLength: 200, description: 'Human on whose behalf the intent is submitted (informational; the caller identity is the proof key).' },
                        attachments: {
                            type: 'array',
                            maxItems: options.maxAttachments ?? 4,
                            description:
                                `Optional multimodal inputs (architecture diagrams, screenshots, requirement documents) for a structured payload. Allowed types: ${(options.attachmentTypes ?? []).join(', ') || 'see CONFIGURATION.md'}; ` +
                                `at most ${options.maxAttachmentBytes ?? 'the configured number of'} bytes each once decoded. Text attachments and descriptions pass the prompt firewall; images go to vision-capable agents only.`,
                            items: { $ref: '#/components/schemas/Attachment' }
                        }
                    }
                },
                Attachment: {
                    type: 'object',
                    required: ['name', 'mimeType', 'data'],
                    properties: {
                        name: { type: 'string', maxLength: 200 },
                        mimeType: { type: 'string', enum: [...(options.attachmentTypes ?? [])], description: 'Media type of `data`.' },
                        data: { type: 'string', contentEncoding: 'base64', description: 'Base64 content.' },
                        description: { type: 'string', maxLength: 500, description: 'What the attachment shows; inspected like the payload.' }
                    }
                },
                IntentAccepted: {
                    type: 'object',
                    required: ['intentId', 'workflowId', 'guard'],
                    properties: {
                        intentId: { type: 'string', format: 'uuid' },
                        workflowId: { type: 'string' },
                        guard: { type: 'string', description: 'Prompt-firewall detector that cleared the payload.' },
                        attachments: { type: 'integer', description: 'Attachments accepted with the intent.' }
                    }
                },
                WorkflowView: {
                    type: 'object',
                    required: ['workflowId', 'workflow', 'status'],
                    properties: {
                        workflowId: { type: 'string' },
                        workflow: { type: 'string' },
                        status: { type: 'string', enum: ['RUNNING', 'SUSPENDED', 'COMPLETED', 'HALTED', 'FAILED'] },
                        currentStep: { type: 'integer' },
                        awaiting: { type: 'object', properties: { type: { type: 'string' }, requestId: { type: 'string' }, riskLevel: { type: 'string' } } },
                        outputs: { type: 'object', additionalProperties: true },
                        updatedAt: { type: 'string', format: 'date-time' }
                    },
                    additionalProperties: true
                },
                ManualApproval: {
                    type: 'object',
                    required: ['approved'],
                    properties: { approved: { type: 'boolean' }, comment: { type: 'string', maxLength: 2000 } },
                    description: 'The approver is the authenticated key, never a field of the body.'
                },
                ApprovalResult: {
                    type: 'object',
                    required: ['requestId', 'approved', 'evidence'],
                    properties: {
                        requestId: { type: 'string' },
                        approved: { type: 'boolean' },
                        evidence: { type: 'object', properties: { type: { type: 'string', enum: ['slack-signature', 'manual-callback', 'policy'] }, verified: { type: 'boolean' } } },
                        workflowId: { type: 'string' },
                        status: { type: 'string' }
                    }
                },
                Error: {
                    type: 'object',
                    required: ['error'],
                    properties: { error: { type: 'string', description: 'Stable machine-readable code.' }, detail: { type: 'string' }, category: { type: 'string', description: 'Prompt-firewall category on `PAYLOAD_REJECTED`.' } },
                    additionalProperties: true
                }
            }
        }
    };
}
