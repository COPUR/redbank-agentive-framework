import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countImages, createRuntime, messageText, mockConfig, ScriptedLlmProvider, type CompletionRequest, type ScriptedRule } from '@redbank/shared-core';
import { TopographerAgent } from './agent';
import { renderContextMap } from './diagram';
import { demoDiagram, demoInput, mockRules } from './fixtures';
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
        const prompts = provider.calls.flatMap((call) => call.messages.map(messageText)).join('\n');
        assert.doesNotMatch(prompts, /4111-1111-1111-1111|dba@redbank\.local/);

        // Costs reflect both tiers, and the SLM call is the cheap one.
        const totals = runtime.costs.totals();
        assert.equal(totals.calls, 2);
        assert.ok(totals.byTier.slm < totals.byTier.llm);
        await runtime.close();
    });

    it('reads attached diagrams on the vision tier first and uses them as evidence for the text tiers', async () => {
        const provider = new ScriptedLlmProvider(mockRules);
        const runtime = createRuntime(mockConfig({ agentId: 'agent2-topographer' }), { provider });
        const agent = new TopographerAgent({ cognitive: runtime.cognitive, schemas: new SchemaGenerator(), events: runtime.events, logger: runtime.logger });

        const result = await agent.run({ ...demoInput, diagrams: [demoDiagram] });

        assert.deepEqual(provider.calls.map((call) => call.tier), ['vision', 'slm', 'llm']);
        assert.deepEqual(result.tiersUsed, ['vision', 'slm', 'llm']);
        const visionCall = provider.calls[0];
        assert.equal(countImages(visionCall.messages), 1, 'the diagram travels with the prompt');
        assert.match(messageText(visionCall.messages.at(-1)!), /Architecture diagram "retail-core-context-diagram.png"/);
        assert.equal(result.diagrams?.length, 1);
        assert.equal(result.diagrams?.[0].systems.length, 3);

        const extractionPrompt = messageText(provider.calls[1].messages.at(-1)!);
        assert.match(extractionPrompt, /Architecture diagrams attached to the request show:/);
        assert.match(extractionPrompt, /Nightly Reconciliation \(batch\)/);
        const splitPrompt = messageText(provider.calls[2].messages.at(-1)!);
        assert.match(splitPrompt, /Mobile Channel → Monolithic Core Banking \(balance & card enquiries\)/);
        assert.ok(runtime.costs.totals().byTier.vision > 0, 'vision inference is metered');
        await runtime.close();
    });

    it('rejects a bounded context that claims a database the export never mentioned', async () => {
        const splitRule = mockRules.find((rule) => rule.name === 'topology-split')!;
        const inventing: ScriptedRule[] = [
            ...mockRules.filter((rule) => rule.name !== 'topology-split'),
            {
                ...splitRule,
                name: 'topology-split-inventing',
                respond: (text: string, request: CompletionRequest) => {
                    const split = structuredClone(typeof splitRule.respond === 'function' ? (splitRule.respond as (t: string, r: CompletionRequest) => unknown)(text, request) : splitRule.respond) as { boundedContexts: Array<{ databases: string[] }> };
                    if (request.metadata.attempt === 1) split.boundedContexts[0].databases.push('ORA-PHANTOM-99');
                    return split;
                }
            }
        ];
        const provider = new ScriptedLlmProvider(inventing);
        const runtime = createRuntime(mockConfig({ agentId: 'agent2-topographer' }), { provider });
        const agent = new TopographerAgent({ cognitive: runtime.cognitive, schemas: new SchemaGenerator(), events: runtime.events, logger: runtime.logger });

        const result = await agent.run(demoInput);
        assert.equal(provider.calls.length, 3, 'extraction, an ungrounded split, the corrected split');
        assert.match(messageText(provider.calls[2].messages.at(-1)!), /'ORA-PHANTOM-99' does not exist in the extracted database inventory/);
        assert.ok(result.split.boundedContexts.every((context) => !context.databases.includes('ORA-PHANTOM-99')));
        await runtime.close();
    });
});

describe('renderContextMap', () => {
    it('renders the accepted split as a deterministic Mermaid context map with domains, CDE marking and databases', () => {
        const split = {
            boundedContexts: [
                { name: 'Account Service', databases: ['ORA-CORE-01'], isCde: false, migrationPattern: 'STRANGLER_FIG' as const, domain: 'accounts' as const },
                { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG' as const, domain: 'cards' as const },
                { name: 'Channel Sessions', databases: ['PG-CHANNEL-02'], isCde: false, migrationPattern: 'LIFT_AND_SHIFT' as const }
            ],
            estimatedMonthlyCostUsd: 4500
        };
        const extraction = { databases: [{ name: 'ORA-CORE-01', engine: 'Oracle 19c', owningSystem: 'Core', holdsCardholderData: true }], services: [] };
        const mermaid = renderContextMap('Retail Core (AE)', split, extraction);

        assert.match(mermaid, /^flowchart LR\n/);
        assert.match(mermaid, /subgraph domain_accounts\["accounts domain"\]/);
        assert.match(mermaid, /subgraph domain_unassigned\["unassigned domain"\]/);
        assert.match(mermaid, /ctx1\["Card Service #40;CDE#41;\\nstrangler fig · CDE"\]/, 'parentheses are escaped for Mermaid');
        assert.match(mermaid, /db0\[\("ORA-CORE-01\\nOracle 19c"\)\]/, 'databases are cylinders with their engine');
        assert.match(mermaid, /ctx0 --> db0\n/);
        assert.match(mermaid, /ctx1 --> db0\n/);
        assert.match(mermaid, /class ctx1 cde;/);
        assert.equal(renderContextMap('Retail Core (AE)', split, extraction), mermaid, 'deterministic');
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
