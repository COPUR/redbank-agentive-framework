import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { halted, silentLogger, type ApprovalDecision, type ApprovalRequest } from '@redbank/shared-core';
import { DurableWorkflowRuntime, type ChildWorkflowStarter } from './runtime';
import { InMemoryStateStore } from './state_store';
import { buildBlueprintLld, DevelopDomainMicroservice, type DesignOutcome } from './workflows/develop_domain_microservice';
import { demoEstateIntent, DevelopEstate } from './workflows/develop_estate';
import { createDemoActivities } from './workflows/provision_sovereign_ledger';

const approval = (requestId: string, approved: boolean): ApprovalDecision => ({
    requestId,
    approved,
    approver: 'cab.chair',
    decidedAt: new Date().toISOString(),
    evidence: { type: 'slack-signature', verified: true }
});

function fleet(options: { scaffoldDir?: string; onApprovalRequested?: (request: ApprovalRequest) => void } = {}) {
    const lateBound: { runtime?: DurableWorkflowRuntime } = {};
    const children: ChildWorkflowStarter = { startChild: (...args) => lateBound.runtime!.startChild(...args) };
    let counter = 0;
    const activities = createDemoActivities({ logger: silentLogger, children, scaffoldDir: options.scaffoldDir, onApprovalRequested: options.onApprovalRequested, idGenerator: () => `req-${++counter}` });
    const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(DevelopDomainMicroservice).register(DevelopEstate);
    lateBound.runtime = runtime;
    return { runtime, activities };
}

const domainRequest = {
    domain: 'cards' as const,
    boundedContext: { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG' },
    requirements: 'Tokenise the PAN at the boundary.',
    estate: 'Retail Core (AE)',
    requestedBy: 'lead.architect'
};

describe('Develop_Domain_Microservice', () => {
    it('routes design and generation to the requested domain, gates on the CAB and publishes the scaffold', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'redbank-scaffold-'));
        try {
            const requests: ApprovalRequest[] = [];
            const { runtime } = fleet({ scaffoldDir: dir, onApprovalRequested: (request) => void requests.push(request) });
            const suspended = await runtime.start('Develop_Domain_Microservice', domainRequest, 'wf-dom-1');
            assert.equal(suspended.status, 'SUSPENDED');
            assert.equal(suspended.currentStep, 3);
            assert.deepEqual(suspended.outputs.reviewDesign, { reviewed: false, acceptedTerms: [] }, 'a grounded design needs no vocabulary review');
            assert.equal(suspended.awaiting?.type, 'approval');
            assert.match(suspended.awaiting?.context ?? '', /CAB approval to scaffold 'cards-card-service-cde' \(cards, PCI scope CDE, risk CRITICAL/);
            assert.match(suspended.awaiting?.context ?? '', /requested by lead.architect/);
            assert.deepEqual(requests[0].metadata, { workflowId: 'wf-dom-1', subject: 'cards-card-service-cde', domain: 'cards', boundedContext: 'Card Service (CDE)', fingerprint: 'demo0000deadbeef', riskLevel: 'CRITICAL' });
            assert.ok(suspended.outputs.scanDesign, 'Agent 3 scanned the design before the gate');

            const completed = await runtime.signal('wf-dom-1', { type: 'approval', decision: approval('req-1', true) });
            assert.equal(completed.status, 'COMPLETED');
            const published = completed.outputs.publishScaffold as { repository: string; branch: string; files: number; writtenTo?: string };
            assert.equal(published.repository, 'redbank/cards-card-service-cde');
            assert.equal(published.branch, 'scaffold/cards-card-service-cde/demo0000deadbeef');
            assert.equal(published.files, 1);
            assert.equal(published.writtenTo, join(dir, 'cards-card-service-cde'));
            assert.match(await readFile(join(dir, 'cards-card-service-cde', 'README.md'), 'utf8'), /# cards-card-service-cde/);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('asks a human about ungrounded terms before anything else, learns them on approval and rejects the design on denial', async () => {
        const requests: ApprovalRequest[] = [];
        const { runtime, activities } = fleet({ onApprovalRequested: (request) => void requests.push(request) });
        const original = activities['cards.designService'];
        activities['cards.designService'] = async (ctx) => {
            const designed = (await original(ctx)) as Record<string, unknown>;
            return { ...designed, ungroundedTerms: ['loyaltyTier', 'weatherForecast'], grounding: { grounded: false, issues: [{ path: 'aggregates.0.fields.8.name', message: "'loyaltyTier' uses \"loyalty\", \"tier\"", term: 'loyaltyTier' }] } };
        };
        const generateInputs: unknown[] = [];
        const originalGenerate = activities['cards.generateService'];
        activities['cards.generateService'] = async (ctx) => {
            generateInputs.push(ctx.input);
            return originalGenerate(ctx);
        };

        const suspended = await runtime.start('Develop_Domain_Microservice', domainRequest, 'wf-dom-5');
        assert.equal(suspended.status, 'SUSPENDED');
        assert.equal(suspended.currentStep, 1, 'the vocabulary review comes before the regulatory scan and the CAB gate');
        assert.match(suspended.awaiting?.context ?? '', /uses 2 term\(s\) that appear in neither the requirement nor the cards ubiquitous language: loyaltyTier, weatherForecast/);
        assert.equal(requests[0].metadata?.kind, 'grounding-review');
        assert.deepEqual(requests[0].metadata?.ungroundedTerms, ['loyaltyTier', 'weatherForecast']);

        const reviewed = await runtime.signal('wf-dom-5', { type: 'approval', decision: approval('req-1', true) });
        assert.equal(reviewed.status, 'SUSPENDED', 'now waiting at the CAB gate');
        assert.equal(reviewed.currentStep, 3);
        const completed = await runtime.signal('wf-dom-5', { type: 'approval', decision: approval('req-2', true) });
        assert.equal(completed.status, 'COMPLETED');
        assert.deepEqual((generateInputs[0] as { acceptedTerms: string[]; acceptedBy: string }).acceptedTerms, ['loyaltyTier', 'weatherForecast']);
        assert.equal((generateInputs[0] as { acceptedBy: string }).acceptedBy, 'cab.chair');

        const denied = await runtime.start('Develop_Domain_Microservice', domainRequest, 'wf-dom-6');
        const rejected = await runtime.signal('wf-dom-6', { type: 'approval', decision: approval('req-3', false) });
        assert.equal(denied.status, 'SUSPENDED');
        assert.equal(rejected.status, 'HALTED');
        assert.match(rejected.haltReason ?? '', /reviewDesign: denied by cab.chair/);
    });

    it('halts when the design scan finds a violation, and fails cleanly for an unknown domain worker', async () => {
        const { runtime, activities } = fleet();
        activities['agent3.scanDesign'] = async (ctx) => halted(`${(ctx.input as { lldId: string }).lldId}: DATA_RESIDENCY_EGRESS`);
        const haltedRun = await runtime.start('Develop_Domain_Microservice', domainRequest, 'wf-dom-2');
        assert.equal(haltedRun.status, 'HALTED');
        assert.match(haltedRun.haltReason ?? '', /scanDesign: LLD-wf-dom-2: DATA_RESIDENCY_EGRESS/);

        delete activities['lending.designService'];
        const failed = await runtime.start('Develop_Domain_Microservice', { ...domainRequest, domain: 'lending' }, 'wf-dom-3');
        assert.equal(failed.status, 'FAILED');
        assert.match(failed.error ?? '', /No activity registered for 'lending.designService'/);
        await assert.rejects(runtime.start('Develop_Domain_Microservice', { ...domainRequest, domain: 'weather' }, 'wf-dom-4'), /domain: Invalid enum value/);
    });

    it('phrases the blueprint as an LLD Agent 3 can judge', () => {
        const outcome: DesignOutcome['blueprint'] = {
            domain: 'cards',
            boundedContext: 'Card Service (CDE)',
            design: {
                serviceName: 'cards-card-authorisation',
                summary: 'Card issuing and authorisation.',
                aggregates: [{ name: 'CardAccount', identifier: 'cardId', fields: [{ name: 'cardId', type: 'uuid', classification: 'INTERNAL', protection: 'NONE' }, { name: 'pan', type: 'string', classification: 'RESTRICTED', protection: 'TOKENISED' }] }],
                commands: [{ name: 'issueCard', aggregate: 'CardAccount', emits: 'CardIssued' }],
                queries: [],
                events: [{ name: 'CardIssued' }],
                dependencies: [{ service: 'ledger-postings', kind: 'async', purpose: 'settlement' }],
                security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' }
            },
            adjustments: [{ rule: 'pci.sad-storage', detail: 'Removed cvv', severity: 'blocking' }],
            riskLevel: 'CRITICAL',
            pciScope: 'CDE',
            regulations: [],
            fingerprint: 'abc'
        };
        const lld = buildBlueprintLld(domainRequest, outcome, 'wf-9');
        assert.equal(lld.lldId, 'LLD-wf-9');
        assert.equal(lld.service, 'cards-card-authorisation');
        assert.match(lld.content as string, /^Low-level design generated by the cards domain agent/);
        assert.match(lld.content as string, /Restricted data: CardAccount\.pan \(tokenised\)/);
        assert.match(lld.content as string, /\[blocking\] pci\.sad-storage/);
        assert.deepEqual(lld.facts, { hasFapi2: true, hasMtls: true });
        assert.equal((lld.origin as { agentId: string }).agentId, 'domain-cards');
    });
});

describe('Develop_Estate (child workflows)', () => {
    it('fans the topology out to one child per domain, waits for all of them and summarises', async () => {
        const { runtime } = fleet();
        const parent = await runtime.start('Develop_Estate', demoEstateIntent, 'wf-estate');
        assert.equal(parent.status, 'SUSPENDED');
        assert.deepEqual(parent.awaiting, { type: 'children', workflowIds: ['wf-estate-account-service', 'wf-estate-card-service-cde'], context: '2 microservice(s) being developed for "Retail Core (AE)"' });
        await runtime.idle();
        assert.equal((await runtime.findAwaiting('req-1'))?.parent?.workflowId, 'wf-estate', 'approvals are found on the children, never on the parent');

        const children = (await runtime.list()).filter((summary) => summary.parent?.workflowId === 'wf-estate');
        assert.equal(children.length, 2);
        assert.ok(children.every((child) => child.status === 'SUSPENDED' && child.awaiting?.type === 'approval'));
        assert.deepEqual(children.map((child) => child.parent), [{ workflowId: 'wf-estate', step: 'developServices' }, { workflowId: 'wf-estate', step: 'developServices' }]);

        // Both approvals land at once: the parent must gather both outcomes despite the race.
        await Promise.all(
            children.map((child) => runtime.signal(child.workflowId, { type: 'approval', decision: approval((child.awaiting as { requestId: string }).requestId, true) }))
        );
        await runtime.idle();

        const done = (await runtime.get('wf-estate'))!;
        assert.equal(done.status, 'COMPLETED', JSON.stringify(done.history));
        const gathered = (done.outputs.developServices as { children: Array<{ workflowId: string; status: string; result: { repository: string } }> }).children;
        assert.deepEqual(gathered.map((child) => child.status), ['COMPLETED', 'COMPLETED']);
        assert.deepEqual(gathered.map((child) => child.result.repository).sort(), ['redbank/accounts-account-service', 'redbank/cards-card-service-cde']);
        const summary = done.outputs.summariseServices as { completed: number; halted: number; failed: number; services: Array<{ service: string; branch: string }> };
        assert.deepEqual({ completed: summary.completed, halted: summary.halted, failed: summary.failed }, { completed: 2, halted: 0, failed: 0 });
        assert.ok(summary.services.every((service) => service.branch.startsWith('scaffold/')));
        assert.deepEqual(done.history.filter((entry) => entry.event === 'resumed').map((entry) => entry.detail), ['children:completed']);
    });

    it('records a denied child as HALTED and still completes the estate', async () => {
        const { runtime } = fleet();
        await runtime.start('Develop_Estate', demoEstateIntent, 'wf-estate-2');
        await runtime.idle();
        const children = (await runtime.list()).filter((summary) => summary.parent?.workflowId === 'wf-estate-2');
        const [first, second] = children;
        await runtime.signal(first.workflowId, { type: 'approval', decision: { ...approval((first.awaiting as { requestId: string }).requestId, false), comment: 'Not this quarter' } });
        await runtime.idle();
        assert.equal((await runtime.get('wf-estate-2'))?.status, 'SUSPENDED', 'one child is still running');
        await runtime.signal(second.workflowId, { type: 'approval', decision: approval((second.awaiting as { requestId: string }).requestId, true) });
        await runtime.idle();
        const done = (await runtime.get('wf-estate-2'))!;
        assert.equal(done.status, 'COMPLETED');
        const summary = done.outputs.summariseServices as { completed: number; halted: number; services: Array<{ status: string; reason?: string }> };
        assert.deepEqual({ completed: summary.completed, halted: summary.halted }, { completed: 1, halted: 1 });
        assert.match(summary.services.find((service) => service.status === 'HALTED')?.reason ?? '', /Not this quarter/);
    });

    it('asks a human to assign unmapped contexts, applies the answer, and treats "no" as an answer', async () => {
        const requests: ApprovalRequest[] = [];
        const { runtime, activities } = fleet({ onApprovalRequested: (request) => void requests.push(request) });
        activities['agent2.proposeTopology'] = async () => ({
            estate: 'x',
            boundedContexts: [
                { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG', domain: 'cards' },
                { name: 'Mystery Box', databases: [], isCde: false, migrationPattern: 'RETIRE' },
                { name: 'Weather Widget', databases: [], isCde: false, migrationPattern: 'RETIRE' }
            ],
            ddl: {}
        });

        const asked = await runtime.start('Develop_Estate', demoEstateIntent, 'wf-estate-3');
        assert.equal(asked.status, 'SUSPENDED');
        assert.equal(asked.currentStep, 1, 'nothing is developed before the assignment is settled');
        assert.match(asked.awaiting?.context ?? '', /2 bounded context\(s\) of "Retail Core \(AE\)" have no owning domain: "Mystery Box", "Weather Widget"/);
        assert.deepEqual(requests[0].metadata?.unmapped, ['Mystery Box', 'Weather Widget']);

        // Approve with one assignment: Mystery Box goes to the ledger agent; Weather Widget stays out.
        await runtime.signal('wf-estate-3', { type: 'approval', decision: { ...approval('req-1', true), comment: 'mystery box=ledger; Weather Widget=meteorology' } });
        await runtime.idle();
        const fanned = (await runtime.get('wf-estate-3'))!;
        assert.equal(fanned.status, 'SUSPENDED');
        assert.deepEqual((fanned.awaiting as { workflowIds: string[] }).workflowIds, ['wf-estate-3-card-service-cde', 'wf-estate-3-mystery-box']);
        assert.match((fanned.awaiting as { context: string }).context, /unmapped: Weather Widget/);

        // A denial is an answer: only the mapped context is developed.
        activities['agent2.proposeTopology'] = async () => ({
            estate: 'x',
            boundedContexts: [
                { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG', domain: 'cards' },
                { name: 'Mystery Box', databases: [], isCde: false, migrationPattern: 'RETIRE' }
            ],
            ddl: {}
        });
        const second = await runtime.start('Develop_Estate', demoEstateIntent, 'wf-estate-4');
        await runtime.signal('wf-estate-4', { type: 'approval', decision: approval((second.awaiting as { requestId: string }).requestId, false) });
        await runtime.idle();
        const denied = (await runtime.get('wf-estate-4'))!;
        assert.equal(denied.status, 'SUSPENDED', 'the estate continues with the mapped contexts');
        assert.deepEqual((denied.awaiting as { workflowIds: string[] }).workflowIds, ['wf-estate-4-card-service-cde']);
        assert.deepEqual(denied.history.filter((entry) => entry.event === 'resumed').map((entry) => entry.detail), ['approval:denied']);
    });

    it('halts when no bounded context maps to a domain even after the human answered, and rejects stray child signals', async () => {
        const { runtime, activities } = fleet();
        activities['agent2.proposeTopology'] = async () => ({ estate: 'x', boundedContexts: [{ name: 'Mystery Box', databases: [], isCde: false, migrationPattern: 'RETIRE' }], ddl: {} });
        const asked = await runtime.start('Develop_Estate', demoEstateIntent, 'wf-estate-5');
        assert.equal(asked.status, 'SUSPENDED');
        const haltedRun = await runtime.signal('wf-estate-5', { type: 'approval', decision: approval('req-1', true) });
        assert.equal(haltedRun.status, 'HALTED');
        assert.match(haltedRun.haltReason ?? '', /no bounded context of "Retail Core \(AE\)" could be mapped to a domain \(Mystery Box\)/);
        await assert.rejects(
            runtime.signal('wf-estate-5', { type: 'child-completed', child: { workflowId: 'nope', workflow: 'x', status: 'COMPLETED' } }),
            /only SUSPENDED/
        );
    });
});
