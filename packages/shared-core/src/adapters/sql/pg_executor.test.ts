import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError } from '../../errors';
import { assertPostgresUrl, createSqlExecutor, redactDatabaseUrl, type PgLikeModule, type PgLikePoolConfig } from './pg_executor';

function fakeDriver(rows: unknown[] = []) {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const configs: PgLikePoolConfig[] = [];
    let ended = 0;
    const driver: PgLikeModule = {
        Pool: class {
            constructor(config: PgLikePoolConfig) {
                configs.push(config);
            }
            async query(text: string, values?: unknown[]) {
                calls.push({ text, values });
                return { rows };
            }
            async end() {
                ended += 1;
            }
        }
    };
    return { driver, calls, configs, ended: () => ended };
}

describe('createSqlExecutor', () => {
    it('wraps a node-postgres pool in the SqlExecutor contract and closes it once', async () => {
        const fake = fakeDriver([{ id: 1 }]);
        const connection = await createSqlExecutor('postgres://redbank:secret@db.internal:5432/redbank', { loadDriver: async () => fake.driver, poolSize: 3 });

        const { rows } = await connection.sql<{ id: number }>('SELECT $1::int AS id', [1]);
        assert.deepEqual(rows, [{ id: 1 }]);
        assert.deepEqual(fake.calls, [{ text: 'SELECT $1::int AS id', values: [1] }]);
        assert.equal(fake.configs[0].connectionString, 'postgres://redbank:secret@db.internal:5432/redbank');
        assert.equal(fake.configs[0].max, 3);
        assert.equal(connection.driver, 'pg');

        await connection.close();
        await connection.close();
        assert.equal(fake.ended(), 1);
    });

    it('explains a missing driver as a configuration error with the install hint', async () => {
        await assert.rejects(
            createSqlExecutor('postgres://db/redbank', {
                loadDriver: async () => {
                    throw Object.assign(new Error("Cannot find package 'pg'"), { code: 'ERR_MODULE_NOT_FOUND' });
                }
            }),
            (error: unknown) => error instanceof ConfigError && /npm install pg/.test(error.message)
        );
        await assert.rejects(
            createSqlExecutor('postgres://db/redbank', {
                loadDriver: async () => {
                    throw new Error('driver exploded');
                }
            }),
            (error: unknown) => error instanceof Error && !(error instanceof ConfigError) && error.message === 'driver exploded'
        );
    });

    it('refuses non-PostgreSQL URLs before loading any driver', async () => {
        let loaded = false;
        await assert.rejects(
            createSqlExecutor('mysql://db/redbank', {
                loadDriver: async () => {
                    loaded = true;
                    return fakeDriver().driver;
                }
            }),
            (error: unknown) => error instanceof ConfigError && /postgres:\/\//.test(error.message)
        );
        assert.equal(loaded, false);
        assert.throws(() => assertPostgresUrl('not a url'), ConfigError);
        assert.doesNotThrow(() => assertPostgresUrl('postgresql://db/redbank?sslmode=require'));
    });

    it('redacts credentials from the URL used in log lines', () => {
        assert.equal(redactDatabaseUrl('postgres://redbank:s3cret@db:5432/redbank'), 'postgres://redbank:***@db:5432/redbank');
        assert.equal(redactDatabaseUrl('postgres://db/redbank'), 'postgres://db/redbank');
        assert.equal(redactDatabaseUrl('::'), '(unparseable DATABASE_URL)');
    });
});
