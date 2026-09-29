import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { ScriptedLlmProvider } from './adapters/llm/scripted_llm';
import type { SqlConnection } from './adapters/sql/pg_executor';
import { bootstrapAgent } from './bootstrap';
import { silentLogger } from './logger';

function fakeConnection() {
    let closed = 0;
    const connection: SqlConnection = {
        driver: 'fake',
        sql: async () => ({ rows: [] }),
        close: async () => {
            closed += 1;
        }
    };
    return { connection, closed: () => closed };
}

const liveEnv = {
    REDBANK_MODE: 'live',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_TOKEN: 'test-internal-token-0123456789',
    DATABASE_URL: 'postgres://redbank:secret@db.internal:5432/redbank',
    HITL_AUTO_APPROVE_DELAY_MS: '0'
};

describe('bootstrapAgent database wiring', () => {
    it('opens the DATABASE_URL pool in live mode, hands it to the runtime and closes it afterwards', async () => {
        const fake = fakeConnection();
        const seen: string[] = [];
        let cacheStore = '';
        const summary = await bootstrapAgent(
            {
                agentId: 'test-agent',
                env: liveEnv,
                logger: silentLogger,
                provider: new ScriptedLlmProvider([]),
                sqlFactory: async (url) => {
                    seen.push(url);
                    return fake.connection;
                }
            },
            async (runtime) => {
                assert.ok(runtime.sql, 'runtime.sql is the executor from the factory');
                cacheStore = runtime.describe().cacheStore;
                return { outcome: 'SUCCESS' };
            }
        );
        assert.equal(summary.outcome, 'SUCCESS');
        assert.deepEqual(seen, [liveEnv.DATABASE_URL]);
        assert.equal(cacheStore, 'pgvector-cache');
        assert.equal(fake.closed(), 1);
    });

    it('never connects in mock mode and leaves an injected executor alone', async () => {
        let factoryCalls = 0;
        await bootstrapAgent(
            {
                agentId: 'test-agent',
                env: { REDBANK_MODE: 'mock', LOG_LEVEL: 'silent', DATABASE_URL: 'postgres://db/redbank', HITL_AUTO_APPROVE_DELAY_MS: '0' },
                logger: silentLogger,
                sqlFactory: async () => {
                    factoryCalls += 1;
                    return fakeConnection().connection;
                }
            },
            async (runtime) => {
                assert.equal(runtime.sql, undefined);
            }
        );
        const injected = async () => ({ rows: [] });
        await bootstrapAgent(
            {
                agentId: 'test-agent',
                env: liveEnv,
                logger: silentLogger,
                provider: new ScriptedLlmProvider([]),
                sqlExecutor: injected,
                sqlFactory: async () => {
                    factoryCalls += 1;
                    return fakeConnection().connection;
                }
            },
            async (runtime) => {
                assert.equal(runtime.sql, injected);
            }
        );
        assert.equal(factoryCalls, 0);
    });

    it('fails closed when the database cannot be opened in live mode', async () => {
        await assert.rejects(
            bootstrapAgent(
                {
                    agentId: 'test-agent',
                    env: liveEnv,
                    logger: silentLogger,
                    provider: new ScriptedLlmProvider([]),
                    sqlFactory: async () => {
                        throw new Error('connection refused');
                    }
                },
                async () => undefined
            ),
            /connection refused/
        );
    });
});

describe('bootstrapAgent process failure handling', () => {
    // The test runner owns the real process events, so the handlers observe an emitter here.
    it('marks the run FAILED when an unhandled rejection escapes during main', async () => {
        const source = new EventEmitter();
        const summary = await bootstrapAgent(
            { agentId: 'test-agent', env: { REDBANK_MODE: 'mock', LOG_LEVEL: 'silent', HITL_AUTO_APPROVE_DELAY_MS: '0' }, logger: silentLogger, failureSource: source },
            async () => {
                source.emit('unhandledRejection', new Error('forgotten promise'));
                return { outcome: 'SUCCESS', notes: ['work done'] };
            }
        );
        assert.equal(summary.outcome, 'FAILED');
        assert.deepEqual(summary.notes, ['work done', 'stopped after an unhandled error: unhandled rejection: forgotten promise']);
        assert.equal(source.listenerCount('unhandledRejection'), 0, 'handlers are removed after the run');
        process.exitCode = undefined;
    });

    it('stops a serving worker on an unhandled error and reports it', async () => {
        const source = new EventEmitter();
        const summary = await bootstrapAgent(
            {
                agentId: 'test-agent',
                env: { REDBANK_MODE: 'mock', LOG_LEVEL: 'silent', AGENT_MODE: 'serve', AGENT_PORT: '0', HITL_AUTO_APPROVE_DELAY_MS: '0' },
                logger: silentLogger,
                failureSource: source,
                activities: () => ({ 'test.noop': async () => ({}) }),
                onListening: () => {
                    setTimeout(() => source.emit('uncaughtException', new Error('background task died')), 10);
                }
            },
            async () => undefined
        );
        assert.equal(summary.outcome, 'FAILED');
        assert.match(summary.notes.join('\n'), /served 1 activity\(ies\)/);
        assert.match(summary.notes.join('\n'), /uncaught exception: background task died/);
        process.exitCode = undefined;
    });
});
