import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { citationOf, SEED_REGULATORY_RULES } from '../../ports/regulatory';
import type { SqlExecutor } from '../cache/pgvector_cache_store';
import { HashingEmbeddingProvider } from '../embeddings/hashing_embeddings';
import { InMemoryRegulatoryCorpus, resolveCitation } from './in_memory_corpus';
import { PgVectorRegulatoryCorpus } from './pgvector_corpus';

describe('regulatory corpus', () => {
    it('keeps the in-memory seed equal to data/seed_regulations.sql', async () => {
        const sql = await readFile(resolve(__dirname, '../../../../../data/seed_regulations.sql'), 'utf8');
        for (const rule of SEED_REGULATORY_RULES) {
            const tuple = `('${rule.regulator}', '${rule.framework}', '${rule.ruleRef}',`;
            assert.ok(sql.includes(tuple), `seed SQL lacks ${citationOf(rule)}`);
            assert.ok(sql.includes(`'${rule.title}'`), `seed SQL title differs for ${citationOf(rule)}`);
            assert.ok(sql.includes(`'${rule.body}'`), `seed SQL body differs for ${citationOf(rule)}`);
            assert.ok(sql.includes(`'${rule.violationCode}'`));
        }
        assert.equal((sql.match(/\('PCI SSC'|\('CBUAE'/g) ?? []).length, SEED_REGULATORY_RULES.length, 'same number of rules');
    });

    it('retrieves the rules that match a design by meaning and forces the ones behind deterministic findings', async () => {
        const corpus = new InMemoryRegulatoryCorpus(new HashingEmbeddingProvider(256));
        const byMeaning = await corpus.search('The service stores the primary account number in clear text and displays the full PAN on statements', { limit: 2 });
        assert.equal(byMeaning[0].ruleRef, 'Req 3.4');
        assert.equal(byMeaning.length, 2);

        const forced = await corpus.search('Nothing in particular', { limit: 1, violationCodes: ['DATA_RESIDENCY_EGRESS'] });
        assert.equal(forced[0].violationCode, 'DATA_RESIDENCY_EGRESS');
        assert.equal(forced[0].score, 1);
        assert.equal((await corpus.list()).length, SEED_REGULATORY_RULES.length);
    });

    it('resolves citations in the forms models and auditors use', () => {
        const rules = SEED_REGULATORY_RULES;
        assert.equal(resolveCitation(rules, 'PCI-DSS v4 Req 1.2')?.violationCode, 'CDE_DIRECT_ACCESS_DETECTED');
        assert.equal(resolveCitation(rules, 'Req 1.2')?.ruleRef, 'Req 1.2');
        assert.equal(resolveCitation(rules, 'PCI-DSS v4 Requirement 3.4')?.ruleRef, 'Req 3.4');
        assert.equal(resolveCitation(rules, 'pci dss v4 req 4.2')?.ruleRef, 'Req 4.2');
        assert.equal(resolveCitation(rules, 'FAPI2_BYPASS')?.ruleRef, 'FAPI 2.0');
        assert.equal(resolveCitation(rules, 'Open Finance Framework - API Security Standard FAPI 2.0')?.regulator, 'CBUAE');
        assert.equal(resolveCitation(rules, 'PCI-DSS v4 Req 99.1'), undefined);
        assert.equal(resolveCitation(rules, ''), undefined);
    });

    it('queries pgvector with the cosine operator, unions forced codes and back-fills missing embeddings once', async () => {
        const statements: Array<{ text: string; params?: unknown[] }> = [];
        const sql: SqlExecutor = async <Row = Record<string, unknown>>(text: string, params?: unknown[]) => {
            statements.push({ text, params });
            if (/WHERE embedding IS NULL/.test(text)) {
                return { rows: (statements.filter((s) => /WHERE embedding IS NULL/.test(s.text)).length === 1 ? [{ id: 'r1', regulator: 'PCI SSC', framework: 'PCI-DSS v4', rule_ref: 'Req 1.2', title: 't', body: 'b', violation_code: 'CDE_DIRECT_ACCESS_DETECTED', source_url: null }] : []) as Row[] };
            }
            if (/ORDER BY score DESC/.test(text)) {
                return { rows: [{ id: 'r1', regulator: 'PCI SSC', framework: 'PCI-DSS v4', rule_ref: 'Req 1.2', title: 't', body: 'b', violation_code: 'CDE_DIRECT_ACCESS_DETECTED', source_url: null, score: '1' }] as Row[] };
            }
            return { rows: [] as Row[] };
        };
        const corpus = new PgVectorRegulatoryCorpus(sql, new HashingEmbeddingProvider(16));

        const rules = await corpus.search('direct CDE access', { limit: 3, violationCodes: ['CDE_DIRECT_ACCESS_DETECTED'] });
        assert.equal(rules[0].ruleRef, 'Req 1.2');
        assert.equal(rules[0].score, 1);
        assert.ok(statements.some((s) => /UPDATE regulatory_rules SET embedding = \$2::vector/.test(s.text)), 'missing embedding back-filled');
        const search = statements.find((s) => /ORDER BY score DESC/.test(s.text))!;
        assert.match(search.text, /1 - \(embedding <=> \$1::vector\)/);
        assert.deepEqual(search.params?.[2], ['CDE_DIRECT_ACCESS_DETECTED']);

        await corpus.search('again');
        assert.equal(statements.filter((s) => /WHERE embedding IS NULL/.test(s.text)).length, 1, 'back-fill runs once per process');
        assert.throws(() => new PgVectorRegulatoryCorpus(sql, new HashingEmbeddingProvider(16), { table: 'x; drop' }), /Unsafe corpus table name/);
    });
});
