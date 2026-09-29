import type { ScriptedRule } from '@redbank/shared-core';
import type { TopographyInput } from './agent';

export const demoInput: TopographyInput = {
    estateName: 'Retail Core (AE)',
    cmdbExport:
        'CMDB export 2026-09-28\n' +
        'CI: ORA-CORE-01 | Oracle 19c | owner: Monolithic Core Banking | tables: ACCOUNTS, CARDS, CARD_PAN_VAULT\n' +
        'CI: PG-CHANNEL-02 | PostgreSQL 16 | owner: Mobile Channel | tables: SESSIONS, DEVICES\n' +
        'Note from DBA (contact dba@redbank.local): test PAN 4111-1111-1111-1111 present in CARD_PAN_VAULT sample rows.'
};

export const mockRules: ScriptedRule[] = [
    {
        name: 'topology-extraction',
        tier: 'slm',
        when: 'CMDB export',
        respond: {
            databases: [
                { name: 'ORA-CORE-01', engine: 'Oracle 19c', owningSystem: 'Monolithic Core Banking', holdsCardholderData: true },
                { name: 'PG-CHANNEL-02', engine: 'PostgreSQL 16', owningSystem: 'Mobile Channel', holdsCardholderData: false }
            ],
            services: ['Monolithic Core Banking', 'Mobile Channel']
        }
    },
    {
        name: 'topology-split',
        tier: 'llm',
        when: 'Propose bounded contexts',
        respond: {
            boundedContexts: [
                { name: 'Account Service', databases: ['ORA-CORE-01'], isCde: false, migrationPattern: 'STRANGLER_FIG', domain: 'accounts' },
                { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG', domain: 'cards' },
                { name: 'Channel Sessions', databases: ['PG-CHANNEL-02'], isCde: false, migrationPattern: 'LIFT_AND_SHIFT' }
            ],
            estimatedMonthlyCostUsd: 4500,
            rationale: 'Cardholder data in ORA-CORE-01 must be carved into an isolated CDE context; the channel store is already service-aligned.'
        }
    }
];
