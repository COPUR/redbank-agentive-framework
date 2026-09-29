import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    createRuntime,
    DOMAIN_IDS,
    domainProfile,
    inferDomainId,
    InMemoryUbiquitousLanguage,
    catalogueGlossary,
    messageText,
    mockConfig,
    ScriptedLlmProvider,
    Topics,
    type CompletionRequest,
    type DomainId,
    type EmbeddingProvider,
    type ScriptedRule
} from '@redbank/shared-core';
import { createDomainActivities } from './activities';
import { DomainDeveloperAgent, designIdentifiers, ungroundedTerms } from './agent';
import { demoDesign, demoRequest, mockRules } from './fixtures';
import type { ServiceDesign } from './schemas';
import { ScaffoldGenerator } from './generator';
import { applyDomainPolicy } from './policy';
import { ServiceBlueprintSchema, ServiceDesignSchema } from './schemas';

const fixedNow = () => new Date('2026-09-28T12:00:00Z');

function build(domain: DomainId, outputDir?: string, rules: ScriptedRule[] = mockRules, embeddings?: EmbeddingProvider) {
    const provider = new ScriptedLlmProvider(rules);
    const runtime = createRuntime(mockConfig({ agentId: `domain-${domain}` }), { provider });
    const language = new InMemoryUbiquitousLanguage(catalogueGlossary(domain));
    const agent = new DomainDeveloperAgent({ profile: domainProfile(domain), cognitive: runtime.cognitive, events: runtime.events, logger: runtime.logger, language, embeddings, outputDir, now: fixedNow });
    return { agent, runtime, provider, language };
}

/** Stands in for a semantic embedding model: "possessor" means "holder", so cardPossessor lands next to Cardholder. */
class ConceptEmbeddings implements EmbeddingProvider {
    readonly name = 'concept-embeddings';
    readonly dimensions = 128;
    async embed(text: string): Promise<number[]> {
        const vector = new Array<number>(this.dimensions).fill(0);
        for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
            if (raw.length < 2) continue;
            const concept = raw === 'possessor' || raw === 'cardholder' ? 'holder' : raw;
            let hash = 0x811c9dc5;
            for (let i = 0; i < concept.length; i += 1) hash = Math.imul(hash ^ concept.charCodeAt(i), 0x01000193) >>> 0;
            vector[hash % this.dimensions] += 1;
        }
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
        return vector.map((value) => value / norm);
    }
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
    it('learns the language, analyses the boundaries and designs under the domain policy with PII masked', async () => {
        const { agent, runtime, provider, language } = build('cards');
        const before = (await language.terms('cards')).length;
        const result = await agent.design(demoRequest('cards'));
        assert.equal(result.blueprint.design.serviceName, 'cards-card-authorisation');
        assert.equal(result.blueprint.riskLevel, 'CRITICAL');
        assert.deepEqual(provider.calls.map((call) => [call.metadata.purpose, call.tier]), [['GlossaryExtraction', 'slm'], ['BoundaryAnalysis', 'llm'], ['ServiceDesign', 'llm']]);

        // Learning skill: terms the requirement names entered the glossary, scoped to the bounded context.
        assert.deepEqual(result.learned, { added: 3, updated: 0 });
        const learned = (await language.terms('cards', { sources: ['learned'] })).map((term) => term.term);
        assert.deepEqual(learned, ['auditable', 'Card Service (CDE)', 'database-per-service']);
        assert.equal((await language.terms('cards')).length, before + 3);

        // Analysis skill: the context map framed the design and travels with the blueprint.
        assert.deepEqual(result.analysis?.owns, ['CardAccount', 'Authorisation']);
        assert.deepEqual(result.blueprint.analysis, result.analysis);

        // Prefill first, task last; PII never reaches any of the three prompts.
        const design = provider.calls[2];
        const system = messageText(design.messages[0]);
        assert.match(system, /^# Domain knowledge: Cards \(cards\)/);
        assert.match(system, /## Ubiquitous language/);
        assert.match(system, /- database-per-service: Each microservice owns its schema/);
        assert.match(system, /cards-pci-cde-scope/);
        const user = messageText(design.messages[1]);
        assert.match(user, /^Domain: Cards \(cards\)/m);
        assert.match(user, /PCI-DSS scope: CDE/);
        assert.match(user, /Boundary analysis of this context:\nOwns: CardAccount, Authorisation/);
        const everything = provider.calls.flatMap((call) => call.messages.map(messageText)).join('\n');
        assert.doesNotMatch(everything, /platform\.lead@redbank\.local|AE07 0331/);

        // Grounding: every identifier of the demo design is in the requirement or the cards language.
        assert.equal(result.grounding?.grounded, true);
        assert.equal(result.grounding?.rejectedAttempts, 0);
        assert.ok(designIdentifiers(result.blueprint.design).length > 20);

        const history = (runtime.events as unknown as { history: Array<{ topic: string; type: string; payload: { grounded?: boolean } }> }).history;
        const designed = history.find((event) => event.topic === Topics.AGENT_AUDIT && event.type === 'service.designed');
        assert.equal(designed?.payload.grounded, true);
        await runtime.close();
    });

    it('feeds an ungrounded design back to the model, then hands what persists to a human (never accepted silently)', async () => {
        const hallucinating: ScriptedRule[] = [
            ...mockRules.filter((rule) => rule.name !== 'design-cards'),
            {
                name: 'design-cards-hallucinating',
                tier: 'llm',
                when: /^Domain: Cards \(cards\)/m,
                respond: (_text: string, request: CompletionRequest): ServiceDesign => {
                    const design = demoDesign('cards');
                    design.aggregates[0].fields.push({ name: 'loyaltyTier', type: 'string', classification: 'INTERNAL', required: false, protection: 'NONE' });
                    if (request.metadata.attempt >= 2) design.aggregates[0].fields.push({ name: 'weatherForecast', type: 'string', classification: 'INTERNAL', required: false, protection: 'NONE' });
                    return design;
                }
            }
        ];
        const { agent, runtime, provider, language } = build('cards', undefined, hallucinating);
        const result = await agent.design(demoRequest('cards'));
        assert.equal(result.attempts, 3, 'the design was retried with the grounding issues');
        assert.equal(result.grounding?.grounded, false);
        assert.equal(result.grounding?.rejectedAttempts, 2);
        assert.deepEqual(ungroundedTerms(result.grounding), ['loyaltyTier', 'weatherForecast']);
        assert.match(messageText(provider.calls[3].messages.at(-1)!), /'loyaltyTier' uses "loyalty", "tier", which appears in neither the requirement nor the Cards ubiquitous language/);
        assert.ok(result.blueprint.design.aggregates[0].fields.some((field) => field.name === 'loyaltyTier'), 'the design is returned as proposed, flagged, for a human');

        // The review accepted the terms: they enter the language as human terms and the scaffold is generated.
        const generated = await agent.generate(result.blueprint, { acceptedTerms: ['loyaltyTier'], acceptedBy: 'slack:cab-chair' });
        const human = await language.terms('cards', { sources: ['human'] });
        assert.deepEqual(human.map((term) => [term.term, term.boundedContext]), [['loyaltyTier', 'Card Service (CDE)']]);
        assert.match(human[0].definition, /by slack:cab-chair/);
        assert.ok(generated.learned.added >= 1);
        // The approved design's own names became domain vocabulary too.
        const approved = await language.terms('cards', { sources: ['approved-design'] });
        assert.ok(approved.some((term) => term.term === 'authoriseTransaction' && term.kind === 'command'));
        assert.ok(approved.some((term) => term.term === 'TransactionAuthorised' && term.kind === 'event'));
        await runtime.close();
    });

    it('hands the model the vocabulary matched to the request and corrects near-miss identifiers with the nearest canonical term', async () => {
        const drifting: ScriptedRule[] = [
            ...mockRules.filter((rule) => rule.name !== 'design-cards'),
            {
                name: 'design-cards-drifting',
                tier: 'llm',
                when: /^Domain: Cards \(cards\)/m,
                respond: (_text: string, request: CompletionRequest): ServiceDesign => {
                    const design = demoDesign('cards');
                    // First attempt: the model invents its own word for an established concept.
                    if (request.metadata.attempt === 1) design.aggregates[0].fields.push({ name: 'cardPossessor', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'ENCRYPTED' });
                    return design;
                }
            }
        ];
        const { agent, runtime, provider } = build('cards', undefined, drifting, new ConceptEmbeddings());
        const result = await agent.design(demoRequest('cards'));

        // Prompt matching: the request's own concepts were retrieved from the vector index and placed after the stable prefill.
        assert.ok(result.matchedTerms.length > 0, 'terms matched to the request');
        assert.ok(result.matchedTerms.includes('CardAccount') && result.matchedTerms.includes('Card Service (CDE)'), result.matchedTerms.join(', '));
        const system = messageText(provider.calls[2].messages[0]);
        assert.match(system, /^# Domain knowledge: Cards \(cards\)/, 'stable prefill first');
        const schemaAt = system.indexOf('JSON Schema:');
        const contextAt = system.indexOf('## Vocabulary relevant to this request');
        assert.ok(schemaAt > 0 && contextAt > schemaAt, 'request-specific vocabulary comes last, after the schema');

        // Semantic grounding: the drift was corrected in one retry with the canonical term, no human needed.
        assert.equal(result.attempts, 2);
        assert.equal(result.grounding?.grounded, true);
        assert.equal(result.grounding?.rejectedAttempts, 1);
        assert.match(messageText(provider.calls[3].messages.at(-1)!), /'cardPossessor' is not in the requirement nor the Cards ubiquitous language; the closest established term is 'Cardholder' \(role\) \(similarity 0\.\d+\) — use it instead/);
        assert.ok(!result.blueprint.design.aggregates[0].fields.some((field) => field.name === 'cardPossessor'));
        await runtime.close();
    });

    it('discards terms a learning skill invents instead of recording them', async () => {
        const inventing: ScriptedRule[] = [
            { name: 'invents', tier: 'slm', when: /Extract the ubiquitous language/, respond: { terms: [{ term: 'Card Service (CDE)', kind: 'concept', definition: 'named', aliases: [], confidence: 0.9 }, { term: 'Quantum ledger', kind: 'concept', definition: 'invented', aliases: [], confidence: 0.9 }], invariants: [] } },
            ...mockRules.filter((rule) => rule.name !== 'learn-ubiquitous-language')
        ];
        const { agent, runtime, language } = build('cards', undefined, inventing);
        const result = await agent.design(demoRequest('cards'));
        assert.deepEqual(result.learned, { added: 1, updated: 0 });
        assert.equal((await language.terms('cards')).some((term) => term.term === 'Quantum ledger'), false);
        await runtime.close();
    });

    it('refuses requests for another domain and validates blueprints before generating', async () => {
        const { agent, runtime } = build('accounts');
        await assert.rejects(agent.design(demoRequest('cards')), /accounts domain agent/);
        await assert.rejects(agent.design({ domain: 'accounts' }), /boundedContext/);
        await assert.rejects(agent.generate({ nonsense: true }));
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
            const manifest = JSON.parse(await readFile(join(dir, 'payments-payment-order', 'scaffold.manifest.json'), 'utf8')) as { files: Array<{ path: string }> };
            assert.equal(manifest.files.length, 19, 'the analysed design also documents its boundaries and context map');
            assert.ok(manifest.files.some((file) => file.path === 'docs/BOUNDARIES.md') && manifest.files.some((file) => file.path === 'docs/CONTEXT_MAP.mmd'));
            const contextMap = await readFile(join(dir, 'payments-payment-order', 'docs', 'CONTEXT_MAP.mmd'), 'utf8');
            assert.match(contextMap, /^flowchart LR/);
            assert.match(contextMap, /PaymentOrder/);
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
        const generated = (await activities['customer.generateService']({ workflowId: 'wf-1', step: 'generate', input: { blueprint: designed.blueprint }, outputs: {} })) as { files: unknown[]; learned: { added: number } };
        assert.equal(generated.files.length, 20);
        assert.ok(generated.learned.added > 0, 'generating an approved design teaches the shared language');
        assert.ok((await runtime.language.terms('customer', { sources: ['approved-design'] })).length > 0);
        await runtime.close();
    });
});
