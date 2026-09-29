import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createRuntime, DOMAIN_IDS, domainProfile, inferDomainId, mockConfig, ScriptedLlmProvider, Topics, type DomainId } from '@redbank/shared-core';
import { createDomainActivities } from './activities';
import { DomainDeveloperAgent } from './agent';
import { demoDesign, demoRequest, mockRules } from './fixtures';
import { ScaffoldGenerator } from './generator';
import { applyDomainPolicy } from './policy';
import { ServiceBlueprintSchema, ServiceDesignSchema } from './schemas';

const fixedNow = () => new Date('2026-09-28T12:00:00Z');

function build(domain: DomainId, outputDir?: string) {
    const provider = new ScriptedLlmProvider(mockRules);
    const runtime = createRuntime(mockConfig({ agentId: `domain-${domain}` }), { provider });
    const agent = new DomainDeveloperAgent({ profile: domainProfile(domain), cognitive: runtime.cognitive, events: runtime.events, logger: runtime.logger, outputDir, now: fixedNow });
    return { agent, runtime, provider };
}

describe('domain catalogue', () => {
    it('covers every domain with a consistent profile and maps context names to domains', () => {
        for (const id of DOMAIN_IDS) {
            const profile = domainProfile(id);
            assert.equal(profile.id, id);
            assert.ok(profile.bianServiceDomains.length > 0 && profile.regulations.length > 0 && profile.keywords.length > 0);
        }
        assert.equal(inferDomainId('Card Service (CDE)'), 'cards');
        assert.equal(inferDomainId('Account Service'), 'accounts');
        assert.equal(inferDomainId('Payments Hub'), 'payments');
        assert.equal(inferDomainId('Loan Origination'), 'lending');
        assert.equal(inferDomainId('Customer Master (KYC)'), 'customer');
        assert.equal(inferDomainId('Sovereign Ledger'), 'ledger');
        assert.equal(inferDomainId('Open Finance Channel'), 'open-finance');
        assert.equal(inferDomainId('Weather Widget'), undefined);
    });
});

describe('domain policy', () => {
    it('repairs a cards design: CVV removed, PAN tokenised, restricted fields encrypted, risk CRITICAL', () => {
        const blueprint = applyDomainPolicy(demoDesign('cards'), domainProfile('cards'), demoRequest('cards'), fixedNow);
        const card = blueprint.design.aggregates.find((aggregate) => aggregate.name === 'CardAccount')!;
        assert.ok(!card.fields.some((field) => field.name === 'cvv'), 'sensitive authentication data is never stored');
        const pan = card.fields.find((field) => field.name === 'pan')!;
        assert.equal(pan.classification, 'RESTRICTED');
        assert.equal(pan.protection, 'TOKENISED');
        assert.equal(card.fields.find((field) => field.name === 'expiryDate')?.protection, 'ENCRYPTED');
        assert.equal(blueprint.design.serviceName, 'cards-card-authorisation');
        assert.equal(blueprint.riskLevel, 'CRITICAL');
        assert.ok(blueprint.adjustments.some((adjustment) => adjustment.rule === 'pci.sad-storage' && adjustment.severity === 'blocking'));
        assert.equal(blueprint.design.security.authentication, 'FAPI2');
        assert.ok(ServiceBlueprintSchema.safeParse(blueprint).success);
        assert.equal(blueprint.designedAt, '2026-09-28T12:00:00.000Z');
    });

    it('keeps the ledger inside the mesh whatever the model proposes', () => {
        const blueprint = applyDomainPolicy(demoDesign('ledger'), domainProfile('ledger'), demoRequest('ledger'), fixedNow);
        assert.equal(blueprint.design.security.externalExposure, false);
        assert.equal(blueprint.design.security.authentication, 'MTLS_INTERNAL');
        assert.ok(blueprint.adjustments.some((adjustment) => adjustment.rule === 'exposure.internal-only' && adjustment.severity === 'blocking'));
        assert.equal(blueprint.riskLevel, 'HIGH');
    });

    it('is deterministic and repairs dangling references', () => {
        const design = demoDesign('accounts');
        design.commands[0].aggregate = 'Ghost';
        design.commands[0].emits = 'SomethingHappened';
        design.aggregates[0].identifier = 'nope';
        const request = { ...demoRequest('accounts'), serviceName: 'accounts-core' };
        const first = applyDomainPolicy(design, domainProfile('accounts'), request, fixedNow);
        const second = applyDomainPolicy(design, domainProfile('accounts'), request, fixedNow);
        assert.deepEqual(first, second);
        assert.equal(first.design.serviceName, 'accounts-core');
        assert.equal(first.design.commands[0].aggregate, 'CurrentAccount');
        assert.ok(first.design.events.some((event) => event.name === 'SomethingHappened'));
        assert.equal(first.design.aggregates[0].identifier, 'accountId');
        assert.equal(first.design.aggregates[0].fields.find((field) => field.name === 'iban')?.protection, 'ENCRYPTED');
        assert.deepEqual(
            first.adjustments.map((adjustment) => adjustment.rule),
            ['naming.requested', 'structure.unknown-aggregate', 'data.classification', 'data.protection', 'structure.identifier', 'structure.missing-event']
        );
    });

    it('accepts every demo design and produces a valid blueprint for every domain', () => {
        for (const domain of DOMAIN_IDS) {
            assert.ok(ServiceDesignSchema.safeParse(demoDesign(domain)).success, `${domain} fixture violates the design contract`);
            const blueprint = applyDomainPolicy(demoDesign(domain), domainProfile(domain), demoRequest(domain), fixedNow);
            assert.ok(ServiceBlueprintSchema.safeParse(blueprint).success, `${domain} blueprint invalid`);
            assert.ok(blueprint.design.serviceName.startsWith(`${domain}-`) || domain === 'open-finance', `${domain} service name prefixed`);
            assert.equal(blueprint.design.security.dataResidency, 'UAE');
        }
    });
});

describe('scaffold generator', () => {
    it('produces the full scaffold deterministically', () => {
        const blueprint = applyDomainPolicy(demoDesign('cards'), domainProfile('cards'), demoRequest('cards'), fixedNow);
        const generator = new ScaffoldGenerator({ now: fixedNow });
        const first = generator.generate(blueprint, domainProfile('cards'));
        const second = generator.generate(blueprint, domainProfile('cards'));
        assert.deepEqual(first.files, second.files, 'byte-identical output for the same blueprint');
        assert.deepEqual(
            first.files.map((file) => file.path),
            [
                'README.md',
                'docs/COMPLIANCE.md',
                'openapi.yaml',
                'asyncapi.yaml',
                'db/migrations/0001_init.sql',
                'src/domain/types.ts',
                'src/api/server.ts',
                'src/events/outbox.ts',
                'src/index.ts',
                'tests/contract.test.ts',
                'package.json',
                'tsconfig.json',
                'Dockerfile',
                '.github/workflows/ci.yml',
                'deploy/k8s/kustomization.yaml',
                'deploy/k8s/deployment.yaml',
                'deploy/k8s/security.yaml',
                'scaffold.manifest.json'
            ]
        );
        const content = (path: string) => first.files.find((file) => file.path === path)!.content;
        assert.match(content('db/migrations/0001_init.sql'), /pan_token TEXT NOT NULL/);
        assert.doesNotMatch(content('db/migrations/0001_init.sql'), /\bcvv\b/);
        assert.match(content('openapi.yaml'), /fapi2:\n\s+type: oauth2/);
        assert.match(content('openapi.yaml'), /panToken:/);
        assert.match(content('asyncapi.yaml'), /redbank\.cards\.transaction-authorised/);
        assert.match(content('src/api/server.ts'), /verifyDpopProof/);
        assert.match(content('deploy/k8s/security.yaml'), /mode: STRICT/);
        assert.match(content('deploy/k8s/deployment.yaml'), /namespace: cards-cde/);
        assert.match(content('docs/COMPLIANCE.md'), /PCI-DSS v4 \(CDE\)/);
        assert.equal(first.manifest.fingerprint, blueprint.fingerprint);
        assert.equal(first.manifest.files.length, 17);
    });

    it('generates an internal-only service without bearer tokens or gateway ingress', () => {
        const blueprint = applyDomainPolicy(demoDesign('ledger'), domainProfile('ledger'), demoRequest('ledger'), fixedNow);
        const { files } = new ScaffoldGenerator({ now: fixedNow }).generate(blueprint, domainProfile('ledger'));
        const content = (path: string) => files.find((file) => file.path === path)!.content;
        assert.match(content('openapi.yaml'), /type: mutualTLS/);
        assert.doesNotMatch(content('src/api/server.ts'), /verifyDpopProof/);
        assert.match(content('src/api/server.ts'), /x-forwarded-client-cert/);
        assert.match(content('deploy/k8s/security.yaml'), /internal only: no gateway ingress/);
        assert.doesNotMatch(content('package.json'), /security-lib/);
    });
});

describe('DomainDeveloperAgent', () => {
    it('designs under the domain policy, masks PII before inference and publishes audit events', async () => {
        const { agent, runtime, provider } = build('cards');
        const result = await agent.design(demoRequest('cards'));
        assert.equal(result.blueprint.design.serviceName, 'cards-card-authorisation');
        assert.equal(result.blueprint.riskLevel, 'CRITICAL');
        assert.equal(provider.calls.length, 1);
        const prompt = provider.calls[0].messages.map((message) => message.content).join('\n');
        assert.match(prompt, /^Domain: Cards \(cards\)/m);
        assert.match(prompt, /PCI-DSS scope: CDE/);
        assert.doesNotMatch(prompt, /platform\.lead@redbank\.local|AE07 0331/);
        const history = (runtime.events as unknown as { history: Array<{ topic: string; type: string }> }).history;
        assert.ok(history.some((event) => event.topic === Topics.AGENT_AUDIT && event.type === 'service.designed'));
        await runtime.close();
    });

    it('refuses requests for another domain and validates blueprints before generating', async () => {
        const { agent, runtime } = build('accounts');
        await assert.rejects(agent.design(demoRequest('cards')), /accounts domain agent/);
        await assert.rejects(agent.design({ domain: 'accounts' }), /boundedContext/);
        assert.throws(() => agent.generate({ nonsense: true }));
        await runtime.close();
    });

    it('develops a service end to end and writes the scaffold to disk', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'redbank-scaffold-'));
        try {
            const { agent, runtime } = build('payments', dir);
            const result = await agent.develop(demoRequest('payments'));
            assert.equal(result.manifest.serviceName, 'payments-payment-order');
            assert.equal(result.writtenTo, join(dir, 'payments-payment-order'));
            assert.ok((await stat(join(dir, 'payments-payment-order', 'openapi.yaml'))).isFile());
            const manifest = JSON.parse(await readFile(join(dir, 'payments-payment-order', 'scaffold.manifest.json'), 'utf8')) as { files: unknown[] };
            assert.equal(manifest.files.length, 17);
            await runtime.close();
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('exposes namespaced activities per domain', async () => {
        const runtime = createRuntime(mockConfig({ agentId: 'domain-customer' }), { mockRules });
        const activities = createDomainActivities(runtime, 'customer');
        assert.deepEqual(Object.keys(activities), ['customer.designService', 'customer.generateService', 'customer.developService']);
        const designed = (await activities['customer.designService']({ workflowId: 'wf-1', step: 'design', input: demoRequest('customer'), outputs: {} })) as { blueprint: { design: { serviceName: string } } };
        assert.equal(designed.blueprint.design.serviceName, 'customer-profile');
        const generated = (await activities['customer.generateService']({ workflowId: 'wf-1', step: 'generate', input: { blueprint: designed.blueprint }, outputs: {} })) as { files: unknown[] };
        assert.equal(generated.files.length, 18);
        await runtime.close();
    });
});
