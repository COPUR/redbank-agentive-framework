import { createSqlExecutor } from '../adapters/sql/pg_executor';
import { applyMigrations } from '../adapters/sql/migrations';
import { errorMessage } from '../errors';
import { ConsoleLogger, parseLogLevel } from '../logger';

/**
 * Applies the framework's own database migrations and seeds.
 *
 *   DATABASE_URL=postgres://… node packages/shared-core/dist/cli/migrate.js \
 *       --dir data/migrations --seed data/seed_regulations.sql
 *
 * Exit code 0 when every migration is present, 1 on any error. Safe to run on
 * every deployment (pending files only; seeds are idempotent by contract).
 */
async function main(argv: string[]): Promise<number> {
    const logger = new ConsoleLogger({ level: parseLogLevel(process.env.LOG_LEVEL) ?? 'info', context: { tool: 'migrate' } });
    const args = parseArgs(argv);
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
        logger.error('DATABASE_URL is required');
        return 1;
    }
    const connection = await createSqlExecutor(databaseUrl, { logger, poolSize: 1 });
    try {
        const report = await applyMigrations(connection.sql, { directory: args.dir, seeds: args.seeds, logger });
        if (report.drifted.length > 0) logger.warn(`Drifted migration file(s): ${report.drifted.join(', ')} — review before the next release`);
        return 0;
    } finally {
        await connection.close();
    }
}

function parseArgs(argv: string[]): { dir: string; seeds: string[] } {
    let dir = 'data/migrations';
    const seeds: string[] = [];
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--dir') dir = argv[++index] ?? dir;
        else if (arg === '--seed') seeds.push(argv[++index] ?? '');
        else if (arg === '--help' || arg === '-h') {
            process.stdout.write('usage: migrate.js [--dir <migrations directory>] [--seed <file.sql>]...\n');
            process.exit(0);
        } else throw new Error(`Unknown argument '${arg}'`);
    }
    return { dir, seeds: seeds.filter((seed) => seed.length > 0) };
}

main(process.argv.slice(2))
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error) => {
        process.stderr.write(`migrate: ${errorMessage(error)}\n`);
        process.exitCode = 1;
    });
