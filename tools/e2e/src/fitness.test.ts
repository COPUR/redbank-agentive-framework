import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Architecture fitness functions: objective checks of the decisions the ADRs record,
 * run in CI like any other test so a violation is caught before a review ever sees it.
 *
 *   - Dependency rule (ADR 0005): shared-core depends on nothing above it; security-lib
 *     never imports an app; ports never import adapters.
 *   - Data residency (ADR 0002 / 0013): only one adapter may send text to an external model
 *     endpoint, and it must redact; the cloud tier is off by default.
 *   - Ingress contract (ADR 0006): the gateway describes every route it serves in OpenAPI.
 *   - Models produce data, code decides (ADR 0001): no agent calls the inference provider
 *     directly; every model call goes through `CognitiveClient`.
 */
const ROOT = resolve(__dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
        else if (path.endsWith('.ts') && !path.endsWith('.d.ts')) files.push(path);
    }
    return files;
}

function importsOf(file: string): string[] {
    const text = readFileSync(file, 'utf8');
    const specifiers: string[] = [];
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) specifiers.push(match[1]);
    return specifiers;
}

const rel = (file: string) => relative(ROOT, file);

describe('architecture fitness functions', () => {
    it('keeps the dependency rule: apps → security-lib → shared-core → node + zod', () => {
        const violations: string[] = [];
        for (const file of sourceFiles(join(ROOT, 'packages', 'shared-core', 'src'))) {
            for (const specifier of importsOf(file)) {
                if (specifier.startsWith('@redbank/') || specifier.includes('/apps/')) violations.push(`${rel(file)} imports ${specifier}`);
            }
        }
        for (const file of sourceFiles(join(ROOT, 'packages', 'security-lib', 'src'))) {
            for (const specifier of importsOf(file)) {
                if ((specifier.startsWith('@redbank/') && specifier !== '@redbank/shared-core') || specifier.includes('/apps/')) violations.push(`${rel(file)} imports ${specifier}`);
            }
        }
        for (const file of sourceFiles(join(ROOT, 'packages', 'shared-core', 'src', 'ports'))) {
            for (const specifier of importsOf(file)) {
                if (specifier.includes('/adapters/') || specifier.includes('/cognitive/') || specifier.includes('/http/')) violations.push(`port ${rel(file)} imports ${specifier}`);
            }
        }
        assert.deepEqual(violations, []);
    });

    it('lets only the fenced tiered provider hand text to an external model, and keeps the cloud tier off by default', () => {
        const adapters = sourceFiles(join(ROOT, 'packages', 'shared-core', 'src', 'adapters', 'llm')).filter((file) => !file.endsWith('.test.ts'));
        const cloudAware = adapters.filter((file) => /['"]cloud['"]/.test(readFileSync(file, 'utf8')));
        assert.deepEqual(cloudAware.map(rel), ['packages/shared-core/src/adapters/llm/tiered_provider.ts'], 'exactly one adapter knows the cloud tier');
        const tiered = readFileSync(join(ROOT, 'packages', 'shared-core', 'src', 'adapters', 'llm', 'tiered_provider.ts'), 'utf8');
        assert.match(tiered, /redact\(messageText\(message\)\)/, 'every text part is redacted before it leaves');
        assert.match(tiered, /countImages\(request\.messages\) > 0/, 'images never leave');

        const config = readFileSync(join(ROOT, 'packages', 'shared-core', 'src', 'config.ts'), 'utf8');
        assert.match(config, /CLOUD_LLM_ALLOWED: envBoolean\(z\.boolean\(\)\.default\(false\)\)/, 'the escalation tier is opt-in');
        const runtime = readFileSync(join(ROOT, 'packages', 'shared-core', 'src', 'runtime.ts'), 'utf8');
        assert.match(runtime, /if \(!options\.redactor\) throw new ConfigError/, 'a live runtime refuses the cloud tier without a redactor');
    });

    it('routes every model call of every agent through CognitiveClient', () => {
        const offenders: string[] = [];
        for (const file of sourceFiles(join(ROOT, 'apps'))) {
            if (file.endsWith('.test.ts') || file.includes('/fixtures')) continue;
            const text = readFileSync(file, 'utf8');
            if (/\.complete\(\s*\{/.test(text) || /provider\.complete\(/.test(text)) offenders.push(rel(file));
            if (/new OpenAiCompatibleLlmProvider\(/.test(text)) offenders.push(rel(file));
        }
        assert.deepEqual(offenders, []);
    });

    it('documents every gateway route in the OpenAPI document', () => {
        const server = readFileSync(join(ROOT, 'apps', 'agent-gateway', 'src', 'server.ts'), 'utf8');
        const openapi = readFileSync(join(ROOT, 'apps', 'agent-gateway', 'src', 'openapi.ts'), 'utf8');
        const routes = Array.from(server.matchAll(/router\.(get|post)\('([^']+)'/g)).map(([, method, path]) => ({ method: method.toUpperCase(), path: path.replace(/:(\w+)/g, '{$1}') }));
        assert.ok(routes.length >= 5, `routes found: ${routes.length}`);
        for (const route of routes) {
            assert.ok(openapi.includes(`'${route.path}': {`), `${route.method} ${route.path} is documented`);
            const section = openapi.slice(openapi.indexOf(`'${route.path}': {`));
            assert.match(section.slice(0, 200), new RegExp(`\\n\\s+${route.method.toLowerCase()}: \\{`), `${route.method} ${route.path} has its method documented`);
        }
    });

    it('never ships a live value in the secret templates or the environment example', () => {
        const secrets = readFileSync(join(ROOT, 'deploy', 'k8s', 'base', 'secrets.yaml'), 'utf8');
        for (const line of secrets.split('\n')) {
            const match = /^\s+([A-Z_]+):\s*(.*)$/.exec(line);
            if (!match) continue;
            const [, key, value] = match;
            assert.ok(value === '""' || value === 'redbank-dev-internal-token', `${key} must stay a placeholder in the template (got ${value})`);
        }
        const env = readFileSync(join(ROOT, '.env.example'), 'utf8');
        for (const key of ['VLLM_API_KEY', 'SLACK_SIGNING_SECRET', 'GIT_TOKEN', 'CLOUD_LLM_API_KEY', 'JIRA_WEBHOOK_SECRET', 'KAFKA_REST_TOKEN']) {
            assert.ok(!new RegExp(`^${key}=\\S`, 'm').test(env), `${key} is never set in .env.example`);
        }
    });
});
