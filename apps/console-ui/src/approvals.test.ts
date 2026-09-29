import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assignmentComment, decisionsOf, isPendingApproval, toPendingApproval, type WorkflowStateLike } from './approvals';

const base = (over: Partial<WorkflowStateLike>): WorkflowStateLike => ({
    workflowId: 'wf-1',
    workflow: 'Develop_Domain_Microservice',
    status: 'SUSPENDED',
    currentStep: 3,
    outputs: {},
    history: [
        { at: '2026-09-29T08:00:00.000Z', event: 'started' },
        { at: '2026-09-29T08:00:01.000Z', step: 'reviewDesign', event: 'step-started' },
        { at: '2026-09-29T08:00:02.000Z', step: 'reviewDesign', event: 'suspended', detail: 'approval:req-1' }
    ],
    createdAt: '2026-09-29T08:00:00.000Z',
    updatedAt: '2026-09-29T08:00:02.000Z',
    ...over
});

const blueprint = {
    domain: 'cards',
    boundedContext: 'Card Issuing',
    riskLevel: 'HIGH',
    pciScope: 'in-scope',
    fingerprint: 'sha256-abc',
    adjustments: [{ rule: 'pci-tokenise', severity: 'HIGH', detail: 'PAN must be tokenised' }],
    design: { serviceName: 'card-issuing-service', aggregates: [{ name: 'Card' }, { name: 'CardAccount' }], commands: [{}, {}, {}], events: [{}], security: { externalExposure: true } }
};

describe('toPendingApproval', () => {
    it('ignores workflows that are not suspended on an approval', () => {
        assert.equal(toPendingApproval(base({ status: 'RUNNING', awaiting: undefined })), undefined);
        assert.equal(toPendingApproval(base({ awaiting: { type: 'children' } })), undefined);
        assert.equal(isPendingApproval(base({ awaiting: { type: 'approval' } })), false, 'no request id → nothing to decide');
    });

    it('shapes a grounding review: the ungrounded terms with their suggestions, from the structured metadata', () => {
        const state = base({
            input: { requestedBy: 'architect@redbank.ae', domain: 'cards' },
            awaiting: {
                type: 'approval',
                requestId: 'req-1',
                context: 'Design review: \'card-issuing-service\' (cards, bounded context "Card Issuing") uses 2 term(s) …',
                riskLevel: 'HIGH',
                agentId: 'agent4-governor',
                requestedAt: '2026-09-29T08:00:02.000Z',
                metadata: {
                    kind: 'grounding-review',
                    workflowId: 'wf-1',
                    subject: 'card-issuing-service',
                    ungroundedTerms: ['plasticHolder', 'swipeLimit'],
                    issues: [
                        { check: 'vocabulary', term: 'plasticHolder', path: 'aggregates[0].fields[2]', message: 'not in the cards ubiquitous language', suggestion: 'Cardholder' },
                        { check: 'vocabulary', term: 'swipeLimit', path: 'aggregates[1].fields[0]', message: 'not in the cards ubiquitous language' }
                    ]
                }
            },
            outputs: { designService: { blueprint, grounding: { grounded: false }, ungroundedTerms: ['plasticHolder', 'swipeLimit'] } }
        });
        const pending = toPendingApproval(state);
        assert.ok(pending);
        assert.equal(pending.kind, 'grounding-review');
        assert.equal(pending.requestId, 'req-1');
        assert.equal(pending.subject, 'card-issuing-service');
        assert.equal(pending.requestedAt, '2026-09-29T08:00:02.000Z');
        assert.equal(pending.requestedBy, 'architect@redbank.ae');
        assert.equal(pending.agentId, 'agent4-governor');
        assert.equal(pending.riskLevel, 'HIGH');
        assert.equal(pending.detail.kind, 'grounding-review');
        if (pending.detail.kind !== 'grounding-review') return;
        assert.equal(pending.detail.domain, 'cards');
        assert.equal(pending.detail.boundedContext, 'Card Issuing');
        assert.deepEqual(pending.detail.terms, [
            { term: 'plasticHolder', path: 'aggregates[0].fields[2]', message: 'not in the cards ubiquitous language', suggestion: 'Cardholder' },
            { term: 'swipeLimit', path: 'aggregates[1].fields[0]', message: 'not in the cards ubiquitous language', suggestion: undefined }
        ]);
    });

    it('classifies by the context prefix when older orchestrators send no metadata, and dates from the history', () => {
        const state = base({
            awaiting: { type: 'approval', requestId: 'req-1', context: 'Design review: \'svc\' …', riskLevel: 'HIGH' },
            outputs: { designService: { blueprint, grounding: { grounded: false, issues: [{ term: 'foo', suggestion: 'Bar' }] }, ungroundedTerms: ['foo'] } }
        });
        const pending = toPendingApproval(state);
        assert.equal(pending?.kind, 'grounding-review');
        assert.equal(pending?.requestedAt, '2026-09-29T08:00:02.000Z', 'the suspension entry of the history');
        assert.equal(pending?.agentId, 'temporal-orchestrator');
        assert.equal(pending?.subject, 'card-issuing-service');
        assert.deepEqual(pending?.detail.kind === 'grounding-review' ? pending.detail.terms : [], [{ term: 'foo', path: undefined, message: undefined, suggestion: 'Bar' }]);
    });

    it('shapes a domain assignment: the unmapped contexts, the domains to pick from and what is already mapped', () => {
        const state = base({
            workflow: 'Fleet_Develop_Estate',
            input: { estate: 'Digital Bank 2027' },
            awaiting: {
                type: 'approval',
                requestId: 'req-2',
                context: 'Domain assignment: 2 bounded context(s) of "Digital Bank 2027" have no owning domain: "Mobile Channel", "Batch Jobs". …',
                riskLevel: 'HIGH',
                metadata: { kind: 'domain-assignment', workflowId: 'wf-1', subject: 'Digital Bank 2027', unmapped: ['Mobile Channel', 'Batch Jobs'], domains: ['cards', 'ledger', 'open-finance'] }
            },
            outputs: { proposeTopology: { boundedContexts: [{ name: 'Card Issuing', domain: 'cards' }, { name: 'Mobile Channel' }, { name: 'Batch Jobs' }] } }
        });
        const pending = toPendingApproval(state);
        assert.equal(pending?.kind, 'domain-assignment');
        assert.equal(pending?.subject, 'Digital Bank 2027');
        assert.deepEqual(pending?.detail, { kind: 'domain-assignment', estate: 'Digital Bank 2027', unmapped: ['Mobile Channel', 'Batch Jobs'], domains: ['cards', 'ledger', 'open-finance'], mapped: [{ name: 'Card Issuing', domain: 'cards' }] });
    });

    it('shapes a CAB gate: design, scan, build-vs-buy and tech-debt summaries from the earlier steps', () => {
        const state = base({
            workflow: 'Provision_Sovereign_Ledger',
            input: { initiative: 'Sovereign Ledger', requestedBy: 'cto@redbank.ae' },
            awaiting: {
                type: 'approval',
                requestId: 'req-3',
                context: 'CAB approval for a custom build of "Sovereign Ledger" (matrix 0.71 vs 0.40, est. $1,200,000) in workflow wf-1',
                riskLevel: 'CRITICAL',
                metadata: { kind: 'approval-gate', workflowId: 'wf-1', subject: 'Sovereign Ledger', initiative: 'Sovereign Ledger', matrix: { build: 0.71, buy: 0.4 } }
            },
            outputs: {
                designService: { blueprint, grounding: { grounded: true }, matchedTerms: ['Card', 'Cardholder'] },
                scanDesign: { lldId: 'LLD-wf-1', verdict: { isValid: false, flaggedViolations: ['PCI-3.4', 'CBUAE-OF-12'], severity: 'HIGH', citations: ['PCI DSS 4.0 §3.4', 'CBUAE Open Finance §12'], rationale: 'PAN storage must be tokenised' }, haltPipeline: false, tra: null },
                evaluateBuildVsBuy: { matrix: { decision: 'BUILD', buildScore: 0.71, buyScore: 0.4, margin: 0.31 }, riskLevel: 'CRITICAL', assessment: { estimatedBuildCostUsd: 1_200_000 } },
                assessTechDebt: { debt: { tdi: 42, techRadar: 'ASSESS' } }
            }
        });
        const pending = toPendingApproval(state);
        assert.equal(pending?.kind, 'cab-gate');
        assert.equal(pending?.riskLevel, 'CRITICAL');
        assert.equal(pending?.subject, 'Sovereign Ledger');
        assert.equal(pending?.requestedBy, 'cto@redbank.ae');
        assert.equal(pending?.detail.kind, 'cab-gate');
        if (pending?.detail.kind !== 'cab-gate') return;
        assert.deepEqual(pending.detail.design, {
            serviceName: 'card-issuing-service',
            domain: 'cards',
            boundedContext: 'Card Issuing',
            riskLevel: 'HIGH',
            pciScope: 'in-scope',
            fingerprint: 'sha256-abc',
            aggregates: 2,
            commands: 3,
            events: 1,
            externalExposure: true,
            adjustments: [{ rule: 'pci-tokenise', severity: 'HIGH', detail: 'PAN must be tokenised' }],
            grounded: true,
            matchedTerms: ['Card', 'Cardholder']
        });
        assert.deepEqual(pending.detail.scan, { lldId: 'LLD-wf-1', isValid: false, severity: 'HIGH', codes: ['PCI-3.4', 'CBUAE-OF-12'], references: ['PCI DSS 4.0 §3.4', 'CBUAE Open Finance §12'], summary: 'PAN storage must be tokenised' });
        assert.deepEqual(pending.detail.buildVsBuy, { decision: 'BUILD', buildScore: 0.71, buyScore: 0.4, margin: 0.31, riskLevel: 'CRITICAL', estimatedBuildCostUsd: 1_200_000 });
        assert.deepEqual(pending.detail.techDebt, { tdi: 42, techRadar: 'ASSESS' });
    });

    it('reads a scan that recorded no verdict (a stand-in) as passed', () => {
        const pending = toPendingApproval(base({ awaiting: { type: 'approval', requestId: 'req-4', context: 'CAB approval to scaffold x', riskLevel: 'HIGH' }, outputs: { designService: { blueprint }, scanDesign: { lldId: 'LLD-1', haltPipeline: false, tra: null } } }));
        assert.equal(pending?.detail.kind, 'cab-gate');
        assert.deepEqual(pending?.detail.kind === 'cab-gate' ? pending.detail.scan : undefined, { lldId: 'LLD-1', isValid: true, severity: undefined, codes: [], references: [], summary: undefined });
    });

    it('falls back to a generic approval carrying the metadata, with HIGH risk when none is given', () => {
        const pending = toPendingApproval(base({ awaiting: { type: 'approval', requestId: 'req-9', context: 'Something new', metadata: { workflowId: 'wf-1', subject: 'thing', extra: 1 } } }));
        assert.equal(pending?.kind, 'approval');
        assert.equal(pending?.riskLevel, 'HIGH');
        assert.deepEqual(pending?.detail, { kind: 'approval', metadata: { workflowId: 'wf-1', subject: 'thing', extra: 1 } });
    });
});

describe('decisionsOf', () => {
    it('collects every recorded approval from the workflows’ outputs, newest first, with its subject and evidence', () => {
        const states: WorkflowStateLike[] = [
            base({
                status: 'COMPLETED',
                input: { estate: 'Digital Bank 2027' },
                outputs: {
                    assignDomains: { approval: { requestId: 'req-2', approved: true, approver: 'console:cab.chair@redbank.ae', decidedAt: '2026-09-29T09:00:00.000Z', comment: 'Mobile Channel=open-finance', evidence: { type: 'console-sso', verified: true } } },
                    other: { notAnApproval: true }
                }
            }),
            base({
                workflowId: 'wf-2',
                status: 'HALTED',
                outputs: {
                    designService: { blueprint },
                    reviewDesign: { approval: { requestId: 'req-1', approved: false, approver: 'slack:U1', decidedAt: '2026-09-29T09:30:00.000Z', evidence: { type: 'slack-signature', verified: true } } },
                    policyGate: { approval: { requestId: 'req-0', approved: true, approver: 'policy:temporal-orchestrator', decidedAt: '2026-09-29T08:30:00.000Z', evidence: { type: 'policy', verified: false } } }
                }
            })
        ];
        const decisions = decisionsOf(states);
        assert.deepEqual(
            decisions.map((decision) => [decision.requestId, decision.subject, decision.approved, decision.approver, decision.step, decision.evidence.type]),
            [
                ['req-1', 'card-issuing-service', false, 'slack:U1', 'reviewDesign', 'slack-signature'],
                ['req-2', 'Digital Bank 2027', true, 'console:cab.chair@redbank.ae', 'assignDomains', 'console-sso'],
                ['req-0', 'card-issuing-service', true, 'policy:temporal-orchestrator', 'policyGate', 'policy']
            ]
        );
        assert.equal(decisions[1].comment, 'Mobile Channel=open-finance');
    });
});

describe('assignmentComment', () => {
    /** The orchestrator's parser (`fleet.assignDomains`), replicated here as the contract the console writes to. */
    const parse = (comment: string) => {
        const assignments = new Map<string, string>();
        for (const pair of comment.split(/[;,\n]+/)) {
            const match = /^\s*(.+?)\s*=\s*([a-z-]+)\s*$/i.exec(pair);
            if (match) assignments.set(match[1].toLowerCase(), match[2].toLowerCase());
        }
        return assignments;
    };

    it('writes `<context>=<domain>` pairs the workflow parses, and keeps the reviewer’s note on its own line', () => {
        const comment = assignmentComment([{ context: 'Mobile Channel', domain: 'open-finance' }, { context: 'Batch Jobs', domain: 'ledger' }], 'Agreed in the Tuesday CAB.');
        assert.equal(comment, 'Mobile Channel=open-finance; Batch Jobs=ledger\nAgreed in the Tuesday CAB.');
        assert.deepEqual(Array.from(parse(comment).entries()), [
            ['mobile channel', 'open-finance'],
            ['batch jobs', 'ledger']
        ]);
    });

    it('neutralises separators inside a context name and skips incomplete pairs', () => {
        const comment = assignmentComment([{ context: 'Cards; Wallets, Loyalty=x', domain: 'cards' }, { context: '', domain: 'ledger' }, { context: 'Treasury', domain: '' }]);
        assert.equal(comment, 'Cards  Wallets  Loyalty x=cards');
        assert.deepEqual(Array.from(parse(comment).entries()), [['cards  wallets  loyalty x', 'cards']]);
        assert.equal(assignmentComment([], undefined), '');
        assert.equal(assignmentComment([], '  just a note  '), 'just a note');
    });
});
