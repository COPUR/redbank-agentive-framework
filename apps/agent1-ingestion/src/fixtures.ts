import type { ScriptedRule } from '@redbank/shared-core';

/**
 * Mock-mode fixtures. They only apply when REDBANK_MODE=mock; in live mode the
 * configured inference endpoint answers. Keeping fixtures next to the agent
 * makes the demo data explicit instead of hiding it in the shared client.
 */
export const demoWebhook = {
    ticketId: 'JIRA-COR-401',
    summary: 'Expose the consumer account balance API securely to the mobile channel',
    description:
        'Product owner notes: partners must authenticate with FAPI 2.0. ' +
        'Test data seen in the ticket: user@redbank.local, card 4111-1111-1111-1111, IBAN AE07 0331 2345 6789 0123 456.',
    reporter: 'product.owner@redbank.local'
};

export const mockRules: ScriptedRule[] = [
    {
        name: 'domain-inference',
        tier: 'llm',
        when: 'JIRA-COR-401',
        // First attempt returns malformed JSON on purpose, so the demo shows the real recovery loop.
        failFirst: { attempts: 1, mode: 'malformed_json' },
        respond: {
            inferredDomain: 'Consumer Account Service',
            bianServiceDomain: 'Current Account',
            confidence: 0.98,
            pciDssRequirements: ['1.2', '4.2'],
            rationale: 'Balance exposure to an external channel touches account data flows; FAPI 2.0 implies strong customer authentication.'
        }
    }
];
