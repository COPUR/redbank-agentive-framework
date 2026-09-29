import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Logger } from '../../logger';
import type { SqlExecutor } from '../cache/pgvector_cache_store';

/**
 * Plain-SQL migration runner for the framework's own persistence
 * (`data/migrations/*.sql`, applied in file order, tracked in `schema_migrations`).
 *
 * Each pending file is sent as ONE multi-statement command wrapped in a
 * transaction, so a migration either applies completely or not at all and the
 * bookkeeping row is written in the same transaction. Seeds (`ON CONFLICT DO
 * UPDATE` files such as data/seed_regulations.sql) are re-applied on every run
 * by contract: they must be idempotent.
 */
export interface MigrationOptions {
    /** Directory holding `*.sql` migration files. */
    directory: string;
    /** Seed files applied after the migrations, every run. */
    seeds?: string[];
    /** Bookkeeping table (default `schema_migrations`). */
    table?: string;
    logger?: Logger;
}

export interface MigrationReport {
    applied: string[];
    skipped: string[];
    seeded: string[];
    /** Files whose content changed after they were applied (never re-run; reported for review). */
    drifted: string[];
}

const FILE_NAME = /^[A-Za-z0-9_.-]+\.sql$/;

export async function applyMigrations(sql: SqlExecutor, options: MigrationOptions): Promise<MigrationReport> {
    const table = options.table ?? 'schema_migrations';
    if (!/^[a-z_][a-z0-9_]*$/i.test(table)) throw new Error(`Unsafe migrations table name '${table}'`);
    const log = options.logger;
    const directory = resolve(options.directory);

    const files = (await readdir(directory)).filter((name) => FILE_NAME.test(name)).sort();
    await sql(
        `CREATE TABLE IF NOT EXISTS ${table} (` +
            'name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())'
    );
    const { rows } = await sql<{ name: string; checksum: string }>(`SELECT name, checksum FROM ${table}`);
    const done = new Map(rows.map((row) => [row.name, row.checksum]));

    const report: MigrationReport = { applied: [], skipped: [], seeded: [], drifted: [] };
    for (const name of files) {
        const content = await readFile(join(directory, name), 'utf8');
        const checksum = createHash('sha256').update(content).digest('hex');
        const previous = done.get(name);
        if (previous !== undefined) {
            if (previous !== checksum) {
                report.drifted.push(name);
                log?.warn(`[Migrations] ${name} was applied with a different content (checksum ${previous.slice(0, 12)}…, now ${checksum.slice(0, 12)}…); not re-run`);
            } else {
                report.skipped.push(name);
            }
            continue;
        }
        log?.info(`[Migrations] applying ${name}`);
        await sql(
            'BEGIN;\n' +
                `${content.trim()}\n;\n` +
                `INSERT INTO ${table} (name, checksum) VALUES ('${name}', '${checksum}');\n` +
                'COMMIT;'
        );
        report.applied.push(name);
    }

    for (const seed of options.seeds ?? []) {
        const path = resolve(seed);
        const content = await readFile(path, 'utf8');
        log?.info(`[Migrations] seeding ${basename(path)}`);
        await sql(`BEGIN;\n${content.trim()}\n;\nCOMMIT;`);
        report.seeded.push(basename(path));
    }

    log?.info(`[Migrations] ${report.applied.length} applied, ${report.skipped.length} already present, ${report.seeded.length} seed file(s), ${report.drifted.length} drifted`);
    return report;
}
