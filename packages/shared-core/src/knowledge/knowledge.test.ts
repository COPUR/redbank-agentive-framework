import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DOMAIN_IDS, domainProfile } from '../schema/domains';
import type { SqlExecutor } from '../adapters/cache/pgvector_cache_store';
import { buildDomainPrefill, renderBoundaryAnalysis } from './prefill';
import { assertSkillCoverage, renderSkills, SKILL_CATALOGUE, skillsFor } from './skills';
import { SqlUbiquitousLanguage } from './sql_language';
import { catalogueGlossary, identifierTokens, InMemoryUbiquitousLanguage, mergeTerm, normaliseTerm, termKey, vocabularyOf, type GlossaryTerm } from './ubiquitous_language';

const learnedAt = '2026-09-29T10:00:00.000Z';
const term = (overrides: Partial<GlossaryTerm>): GlossaryTerm => ({
    term: 'LoyaltyTier',
    definition: 'Tier of the cardholder loyalty programme.',
    domain: 'cards',
    kind: 'value',
    aliases: [],
    source: 'learned',
    confidence: 0.6,
    learnedAt,
    ...overrides
});

describe('ubiquitous language', () => {
    it('ships a catalogue vocabulary for every domain that covers its BIAN domains and protected fields', () => {
        for (const id of DOMAIN_IDS) {
            const terms = catalogueGlossary(id);
            assert.ok(terms.length >= 15, `${id} has ${terms.length} catalogue terms`);
            const vocabulary = vocabularyOf(terms);
            for (const field of domainProfile(id).sensitiveFields) assert.ok(vocabulary.has(field), `${id}: ${field}`);
            // A BIAN name that spells a seed term differently (`Current Account` / `CurrentAccount`) shares its entry.
            for (const bian of domainProfile(id).bianServiceDomains) assert.ok(vocabulary.has(normaliseTerm(bian)), `${id}: ${bian}`);
            assert.ok(terms.every((entry) => entry.domain === id && entry.source === 'catalogue'));
        }
        assert.ok(vocabularyOf(catalogueGlossary('cards')).has('cardaccount'));
        assert.ok(vocabularyOf(catalogueGlossary('cards')).has('merchant'));
    });

    it('splits identifiers into words and keys terms case-insensitively', () => {
        assert.deepEqual(identifierTokens('cardholderName'), ['cardholder', 'name']);
        assert.deepEqual(identifierTokens('PANToken'), ['pan', 'token']);
        assert.deepEqual(identifierTokens('card-authorisation_v2'), ['card', 'authorisation', 'v2']);
        assert.equal(termKey(term({ term: 'Card Account' })), termKey(term({ term: 'cardAccount' })));
        assert.notEqual(termKey(term({ boundedContext: 'Cards' })), termKey(term({})));
    });

    it('learns new terms, merges by source rank and accumulates aliases', async () => {
        const language = new InMemoryUbiquitousLanguage(catalogueGlossary('cards'));
        const before = (await language.terms('cards')).length;

        const first = await language.learn([term({ aliases: ['tier'] })]);
        assert.deepEqual(first, { added: 1, updated: 0 });
        assert.equal((await language.terms('cards')).length, before + 1);

        // A human-accepted definition outranks the learned one; the learned alias survives.
        const second = await language.learn([term({ source: 'human', confidence: 1, definition: 'Loyalty tier as defined by the cards product team.', aliases: ['loyalty level'] })]);
        assert.deepEqual(second, { added: 0, updated: 1 });
        const stored = (await language.terms('cards')).find((entry) => entry.term === 'LoyaltyTier')!;
        assert.equal(stored.source, 'human');
        assert.deepEqual(stored.aliases, ['loyalty level', 'tier']);

        // A lower-ranked source can no longer replace it, but can still contribute aliases.
        await language.learn([term({ source: 'learned', confidence: 0.3, definition: 'model guess', aliases: ['rank'] })]);
        const after = (await language.terms('cards')).find((entry) => entry.term === 'LoyaltyTier')!;
        assert.equal(after.definition, 'Loyalty tier as defined by the cards product team.');
        assert.deepEqual(after.aliases, ['loyalty level', 'rank', 'tier']);

        assert.deepEqual(await language.terms('cards', { sources: ['human'] }), [after]);
        assert.equal((await language.terms('cards', { minConfidence: 0.99 })).length, before + 1);
        assert.equal(mergeTerm(term({ source: 'approved-design', confidence: 1 }), term({ source: 'learned', confidence: 0.2 })).source, 'approved-design');
    });

    it('scopes bounded-context terms to their context', async () => {
        const language = new InMemoryUbiquitousLanguage([]);
        await language.learn([term({ term: 'Shared', boundedContext: undefined }), term({ term: 'Local', boundedContext: 'Card Service' }), term({ term: 'Other', boundedContext: 'Disputes' })]);
        assert.deepEqual((await language.terms('cards', { boundedContext: 'card service' })).map((entry) => entry.term), ['Local', 'Shared']);
        assert.deepEqual((await language.terms('cards')).map((entry) => entry.term), ['Local', 'Other', 'Shared']);
    });
});

describe('SqlUbiquitousLanguage', () => {
    function fakeSql() {
        const statements: Array<{ text: string; params?: unknown[] }> = [];
        const rows = new Map<string, Record<string, unknown>>();
        const sql: SqlExecutor = async <Row = Record<string, unknown>>(text: string, params?: unknown[]) => {
            statements.push({ text, params });
            if (/^INSERT INTO domain_glossary/.test(text.trim())) {
                const [domain, key, context, termName, definition, kind, aliases, source, confidence, at] = params as unknown[];
                const id = `${domain}|${key}|${String(context ?? '').toLowerCase()}`;
                if (/DO NOTHING/.test(text) && rows.has(id)) return { rows: [] as Row[] };
                rows.set(id, { term: termName, definition, domain, bounded_context: context, kind, aliases, source, confidence, learned_at: at });
                return { rows: [] as Row[] };
            }
            if (/term_key = \$2/.test(text)) {
                const [domain, key, context] = params as string[];
                const row = rows.get(`${domain}|${key}|${context.toLowerCase()}`);
                return { rows: (row ? [row] : []) as Row[] };
            }
            if (/WHERE domain = \$1 AND confidence >= \$2/.test(text)) {
                const [domain, min, context] = params as [string, number, string | null];
                const found = Array.from(rows.values()).filter((row) => row.domain === domain && Number(row.confidence) >= min && (!context || !row.bounded_context || String(row.bounded_context).toLowerCase() === context.toLowerCase()));
                return { rows: found as Row[] };
            }
            throw new Error(`unexpected statement: ${text}`);
        };
        return { sql, statements, rows };
    }

    it('seeds the catalogue once, then reads and merges like the in-memory glossary', async () => {
        const fake = fakeSql();
        const language = new SqlUbiquitousLanguage(fake.sql, { seed: catalogueGlossary('ledger') });
        const seeded = await language.terms('ledger');
        assert.equal(seeded.length, catalogueGlossary('ledger').length);
        assert.ok(fake.statements.filter((statement) => /DO NOTHING/.test(statement.text)).length >= seeded.length);

        const inserts = fake.statements.length;
        await language.terms('ledger');
        assert.equal(fake.statements.filter((statement) => /DO NOTHING/.test(statement.text)).length, seeded.length, 'seeding happens once per process');
        assert.equal(fake.statements.length, inserts + 1);

        const report = await language.learn([term({ domain: 'ledger', term: 'SuspenseAccount', aliases: ['suspense'] })]);
        assert.deepEqual(report, { added: 1, updated: 0 });
        const again = await language.learn([term({ domain: 'ledger', term: 'suspense_account', source: 'human', confidence: 1 })]);
        assert.deepEqual(again, { added: 0, updated: 1 });
        const stored = (await language.terms('ledger')).find((entry) => entry.term === 'suspense_account')!;
        assert.equal(stored.source, 'human');
        assert.deepEqual(stored.aliases, ['suspense']);
    });
});

describe('skills and prefill', () => {
    it('covers every domain with shared and domain-specific skills', () => {
        assertSkillCoverage();
        for (const id of DOMAIN_IDS) {
            const analysis = skillsFor(id, 'analysis');
            assert.ok(analysis.some((skill) => skill.id === 'analyze-bounded-context'));
            assert.ok(analysis.some((skill) => skill.domains !== 'all'), `${id} has a domain-specific analysis skill`);
            assert.equal(skillsFor(id, 'learning').length, 2);
        }
        assert.ok(!skillsFor('ledger').some((skill) => skill.id === 'cards-pci-cde-scope'));
        assert.equal(new Set(SKILL_CATALOGUE.map((skill) => skill.id)).size, SKILL_CATALOGUE.length, 'skill ids are unique');
        assert.match(renderSkills(skillsFor('cards', 'analysis')), /### PCI-DSS cardholder-data scope \(cards-pci-cde-scope\)/);
    });

    it('builds a deterministic prefill: domain frame, glossary grouped by kind, skills', async () => {
        const language = new InMemoryUbiquitousLanguage(catalogueGlossary('cards'));
        await language.learn([term({ boundedContext: 'Card Service', confidence: 0.9 }), term({ term: 'Elsewhere', boundedContext: 'Disputes' })]);
        const input = { profile: domainProfile('cards'), terms: await language.terms('cards'), boundedContext: 'Card Service' };
        const prefill = buildDomainPrefill(input);
        assert.equal(prefill, buildDomainPrefill(input));
        assert.match(prefill, /^# Domain knowledge: Cards \(cards\)/);
        assert.match(prefill, /## Ubiquitous language/);
        assert.match(prefill, /aggregate:\n- Authorisation \(also: authorization, auth, authorise, authorize\): A real-time decision/);
        assert.match(prefill, /- LoyaltyTier: Tier of the cardholder loyalty programme\./);
        assert.doesNotMatch(prefill, /Elsewhere/, 'terms of another bounded context are left out');
        assert.match(prefill, /## Skills applied to every design in this domain/);
        assert.match(prefill, /cards-pci-cde-scope/);
        assert.doesNotMatch(prefill, /learn-ubiquitous-language/, 'learning skills are not part of the design prefill');
        assert.ok(prefill.indexOf('## Ubiquitous language') < prefill.indexOf('## Skills'), 'stable sections come before the skills');
    });

    it('renders a boundary analysis for prompts and documentation', () => {
        const text = renderBoundaryAnalysis({
            owns: ['CardAccount', 'Authorisation'],
            upstream: [{ context: 'Accounts', relationship: 'customer-supplier', purpose: 'funding account' }],
            downstream: [],
            invariants: ['debits never exceed the daily limit'],
            integrationEvents: ['TransactionAuthorised'],
            risks: []
        });
        assert.match(text, /Owns: CardAccount, Authorisation/);
        assert.match(text, /- Accounts \(customer-supplier\): funding account/);
        assert.match(text, /Downstream:\n- none/);
        assert.match(text, /Risks:\n- none stated/);
    });
});
