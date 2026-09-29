import type { ScriptedRule } from '@redbank/shared-core';

export const demoRequest = {
    initiative: 'Sovereign Ledger for Retail Deposits',
    requirements:
        'Replace the Oracle ledger with a cloud-native ledger hosted in the UAE region only. ' +
        'Must expose FAPI 2.0 APIs, support AED and multi-currency, and keep all customer data in-country. ' +
        'Programme sponsor: cfo@redbank.ae.',
    buySaaS: { sovereignty: 1, apiCustomization: 2, sla: 3, tco: 1 },
    saasVendor: 'LedgerCloud (EU-hosted SaaS)'
};

export const mockRules: ScriptedRule[] = [
    {
        name: 'build-assessment',
        tier: 'llm',
        when: 'Sovereign Ledger',
        // Two rejected attempts before a valid answer: exercises the recovery loop under a schema violation.
        failFirst: { attempts: 1, mode: 'schema_violation', payload: { customBuild: { sovereignty: 5, apiCustomization: 3, sla: 2, tco: 3 }, estimatedBuildCostUsd: 2_400_000, rationale: 'x' } },
        respond: {
            customBuild: { sovereignty: 3, apiCustomization: 3, sla: 2, tco: 3 },
            estimatedBuildCostUsd: 2_400_000,
            rationale: 'Only a custom build keeps ledger data inside the UAE boundary; SLA is the trade-off during the first year of operation.'
        }
    }
];
