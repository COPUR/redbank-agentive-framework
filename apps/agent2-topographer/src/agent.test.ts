import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntime, mockConfig, ScriptedLlmProvider } from '@redbank/shared-core';
import { TopographerAgent } from './agent';
import { demoInput, mockRules } from './fixtures';
import { SchemaGenerator } from './schema_generator';

describe('TopographerAgent', () => {
    it('routes extraction to the SLM tier and reasoning to the LLM tier, then generates DDL per context', async () => {
        const provider = new ScriptedLlmProvider(mockRules);
        const runtime = createRuntime(mockConfig({ agentId: 'agent2-topographer' }), { provider });
        const agent = new TopographerAgent({ cognitive: runtime.cognitive, schemas: new SchemaGenerator(), events: runtime.events, logger: runtime.logger });

        const result = await agent.run(demoInput);

        assert.deepEqual(provider.calls.map((call) => call.tier), ['slm', 'llm']);
        assert.equal(result.extraction.databases.length, 2);
        assert.equal(result.split.boundedContexts.length, 3);
        assert.match(result.ddl['Card Service (CDE)'], /CDE: yes/);
        assert.match(result.ddl['Card Service (CDE)'], /card_token/);
        assert.doesNotMatch(result.ddl['Card Service (CDE)'], /\bpan\b VARCHAR/i);
        assert.match(result.ddl['Account Service'], /tbl_accounts/);

        // PII from the CMDB note never reaches either tier.
        const prompts = provider.calls.flatMap((call) => call.messages.map((m) => m.content)).join('\n');
        assert.doesNotMatch(prompts, /4111-1111-1111-1111|dba@redbank\.local/);

        // Costs reflect both tiers, and the SLM call is the cheap one.
        const totals = runtime.costs.totals();
        assert.equal(totals.calls, 2);
        assert.ok(totals.byTier.slm < totals.byTier.llm);
        await runtime.close();
    });
});

describe('SchemaGenerator', () => {
    const generator = new SchemaGenerator();

    it('keeps the original account and card DDL (characterisation)', () => {
        assert.match(generator.generateAccountSchema(), /CREATE TABLE tbl_accounts[\s\S]*account_number VARCHAR\(34\) UNIQUE NOT NULL/);
        assert.match(generator.generateCardSchema(), /CREATE TABLE tbl_cards[\s\S]*card_token VARCHAR\(64\) UNIQUE NOT NULL/);
    });

    it('emits no schema for retired components', () => {
        const ddl = generator.generateForContext({ name: 'Legacy', databases: ['X'], isCde: false, migrationPattern: 'RETIRE' });
        assert.match(ddl, /decommissioning/);
        assert.doesNotMatch(ddl, /CREATE TABLE/);
    });
});
