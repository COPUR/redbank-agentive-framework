import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { SqlExecutor } from '../cache/pgvector_cache_store';
import { applyMigrations } from './migrations';

function fakeSql(applied: Array<{ name: string; checksum: string }> = []) {
    const statements: string[] = [];
    const sql: SqlExecutor = async <Row = Record<string, unknown>>(text: string) => {
        statements.push(text);
        if (/^SELECT name, checksum FROM/.test(text)) return { rows: applied as unknown as Row[] };
        return { rows: [] as Row[] };
    };
    return { sql, statements };
}

async function fixtureDirectory(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'rb-migrations-'));
    await writeFile(join(dir, '002_second.sql'), 'CREATE TABLE b (id int);', 'utf8');
    await writeFile(join(dir, '001_first.sql'), 'CREATE TABLE a (id int);\n', 'utf8');
    await writeFile(join(dir, 'README.md'), 'not a migration', 'utf8');
    return dir;
}

describe('applyMigrations', () => {
    it('applies pending files in name order, each in its own transaction with the bookkeeping row', async () => {
        const dir = await fixtureDirectory();
        const { sql, statements } = fakeSql();

        const report = await applyMigrations(sql, { directory: dir });

        assert.deepEqual(report.applied, ['001_first.sql', '002_second.sql']);
        assert.deepEqual(report.skipped, []);
        assert.match(statements[0], /CREATE TABLE IF NOT EXISTS schema_migrations/);
        const first = statements.find((text) => /CREATE TABLE a/.test(text))!;
        assert.match(first, /^BEGIN;\n/);
        assert.match(first, /INSERT INTO schema_migrations \(name, checksum\) VALUES \('001_first\.sql', '[0-9a-f]{64}'\);\nCOMMIT;$/);
        assert.ok(statements.indexOf(first) < statements.findIndex((text) => /CREATE TABLE b/.test(text)));
    });

    it('skips files already recorded and reports drifted content without re-running it', async () => {
        const dir = await fixtureDirectory();
        const { sql: probe, statements: probeStatements } = fakeSql();
        await applyMigrations(probe, { directory: dir });
        const checksum = /VALUES \('001_first\.sql', '([0-9a-f]{64})'\)/.exec(probeStatements.join('\n'))![1];

        const { sql, statements } = fakeSql([
            { name: '001_first.sql', checksum },
            { name: '002_second.sql', checksum: 'deadbeef' }
        ]);
        const report = await applyMigrations(sql, { directory: dir });

        assert.deepEqual(report.skipped, ['001_first.sql']);
        assert.deepEqual(report.drifted, ['002_second.sql']);
        assert.deepEqual(report.applied, []);
        assert.equal(statements.some((text) => /CREATE TABLE/.test(text) && !/IF NOT EXISTS/.test(text)), false);
    });

    it('re-applies seed files on every run inside a transaction', async () => {
        const dir = await fixtureDirectory();
        const seed = join(dir, 'seed.sql');
        await writeFile(seed, "INSERT INTO a VALUES (1) ON CONFLICT DO NOTHING;", 'utf8');
        const { sql, statements } = fakeSql();

        const report = await applyMigrations(sql, { directory: dir, seeds: [seed] });

        assert.deepEqual(report.seeded, ['seed.sql']);
        assert.match(statements.at(-1)!, /^BEGIN;\nINSERT INTO a VALUES \(1\) ON CONFLICT DO NOTHING;\n;\nCOMMIT;$/);
    });

    it('refuses an unsafe bookkeeping table name', async () => {
        const dir = await fixtureDirectory();
        await assert.rejects(applyMigrations(fakeSql().sql, { directory: dir, table: 'x; DROP TABLE y' }), /Unsafe migrations table name/);
    });
});
