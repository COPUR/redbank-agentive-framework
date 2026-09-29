import { ConfigError } from '../../errors';
import type { Logger } from '../../logger';
import type { SqlExecutor } from '../cache/pgvector_cache_store';

/**
 * Database access from `DATABASE_URL`.
 *
 * `@redbank/shared-core` does not import a database driver at build time: the
 * ports only need a `SqlExecutor`. At run time, when `DATABASE_URL` is set, this
 * module loads node-postgres (`pg`, an optional dependency of the package) and
 * wraps a connection pool in that contract. Deployments that prefer another
 * driver inject their own executor through `createRuntime({ sqlExecutor })` or
 * `bootstrapAgent({ sqlExecutor })` and never touch this file.
 */

/** The slice of node-postgres this module relies on; kept minimal so no driver types are required. */
export interface PgLikeQueryResult {
    rows: unknown[];
}

export interface PgLikePool {
    query(text: string, values?: unknown[]): Promise<PgLikeQueryResult>;
    end(): Promise<void>;
}

export interface PgLikePoolConfig {
    connectionString: string;
    max?: number;
    application_name?: string;
    statement_timeout?: number;
    connectionTimeoutMillis?: number;
}

export interface PgLikeModule {
    Pool: new (config: PgLikePoolConfig) => PgLikePool;
}

export interface SqlConnection {
    sql: SqlExecutor;
    /** Human-readable name of the driver behind the executor. */
    driver: string;
    close(): Promise<void>;
}

export interface CreateSqlExecutorOptions {
    /** Loads the driver module; defaults to `import('pg')`. Tests inject a fake. */
    loadDriver?: () => Promise<PgLikeModule>;
    poolSize?: number;
    applicationName?: string;
    statementTimeoutMs?: number;
    connectionTimeoutMs?: number;
    logger?: Logger;
}

const DRIVER_MODULE = 'pg';

async function loadNodePostgres(): Promise<PgLikeModule> {
    // The module name is a variable so the compiler does not require the driver's types.
    const loaded: unknown = await import(DRIVER_MODULE);
    const candidate = (loaded as { default?: unknown }).default ?? loaded;
    if (!candidate || typeof (candidate as { Pool?: unknown }).Pool !== 'function') {
        throw new ConfigError(`The '${DRIVER_MODULE}' module does not export a Pool constructor`);
    }
    return candidate as PgLikeModule;
}

function isModuleNotFound(error: unknown): boolean {
    const code = (error as { code?: string } | undefined)?.code;
    return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
}

/**
 * Opens a connection pool for `databaseUrl` and returns it as a `SqlExecutor`.
 * The URL is validated (scheme `postgres://` or `postgresql://`) before any
 * driver is loaded; the pool connects lazily on the first query.
 */
export async function createSqlExecutor(databaseUrl: string, options: CreateSqlExecutorOptions = {}): Promise<SqlConnection> {
    assertPostgresUrl(databaseUrl);
    let driver: PgLikeModule;
    try {
        driver = await (options.loadDriver ?? loadNodePostgres)();
    } catch (error) {
        if (isModuleNotFound(error)) {
            throw new ConfigError(
                `DATABASE_URL is set but the '${DRIVER_MODULE}' driver is not installed. ` +
                    `Add it to the deployment image (npm install ${DRIVER_MODULE}) or inject a SqlExecutor through createRuntime({ sqlExecutor }).`,
                error
            );
        }
        throw error;
    }
    const pool = new driver.Pool({
        connectionString: databaseUrl,
        max: options.poolSize ?? 8,
        application_name: options.applicationName ?? 'redbank-agentive-framework',
        statement_timeout: options.statementTimeoutMs ?? 30_000,
        connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000
    });
    options.logger?.info(`[SQL] node-postgres pool opened for ${redactDatabaseUrl(databaseUrl)}`);

    const sql: SqlExecutor = async <Row = Record<string, unknown>>(text: string, params?: unknown[]) => {
        const result = await pool.query(text, params);
        return { rows: (result.rows ?? []) as Row[] };
    };
    let closed = false;
    return {
        sql,
        driver: DRIVER_MODULE,
        close: async () => {
            if (closed) return;
            closed = true;
            await pool.end();
        }
    };
}

export function assertPostgresUrl(databaseUrl: string): void {
    let url: URL;
    try {
        url = new URL(databaseUrl);
    } catch {
        throw new ConfigError('DATABASE_URL is not a valid URL');
    }
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
        throw new ConfigError(`DATABASE_URL must use the postgres:// or postgresql:// scheme (got ${url.protocol.replace(/:$/, '')})`);
    }
}

/** `postgres://user:***@host:5432/db` — credentials never reach a log line. */
export function redactDatabaseUrl(databaseUrl: string): string {
    try {
        const url = new URL(databaseUrl);
        if (url.password) url.password = '***';
        return url.toString();
    } catch {
        return '(unparseable DATABASE_URL)';
    }
}
