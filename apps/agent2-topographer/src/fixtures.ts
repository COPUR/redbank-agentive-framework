import type { ScriptedRule } from '@redbank/shared-core';
import type { TopographyInput } from './agent';
import type { DiagramAttachment } from './schemas';

/** A 1×1 PNG standing in for an architecture diagram: the scripted vision tier answers from the rule, real tiers would read the pixels. */
export const demoDiagram: DiagramAttachment = {
    name: 'retail-core-context-diagram.png',
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    description: 'Current-state context diagram of the retail core: monolith, mobile channel, nightly reconciliation batch.'
};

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
        name: 'diagram-reading',
        tier: 'vision',
        when: 'Architecture diagram',
        respond: {
            systems: [
                { name: 'Monolithic Core Banking', kind: 'monolith' },
                { name: 'Mobile Channel', kind: 'channel' },
                { name: 'Nightly Reconciliation', kind: 'batch' }
            ],
            dataStores: [
                { name: 'ORA-CORE-01', engine: 'Oracle', holdsCardholderData: true },
                { name: 'PG-CHANNEL-02', engine: 'PostgreSQL', holdsCardholderData: false }
            ],
            flows: [
                { from: 'Mobile Channel', to: 'Monolithic Core Banking', label: 'balance & card enquiries' },
                { from: 'Nightly Reconciliation', to: 'ORA-CORE-01', label: 'batch read' }
            ],
            notes: ['Legend: red border = cardholder data environment']
        }
    },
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
