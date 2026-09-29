import type { ScriptedRule } from '@redbank/shared-core';

export const demoEvent = {
    component: 'Cards_Domain_Oracle_DB',
    changeType: 'DEPLOYED_OUT_OF_BAND',
    attributes: { engine: 'Oracle 19c', sharedBy: 4, deployedBy: 'dba.oncall@redbank.local' },
    description: 'Hotfix applied directly on the production Oracle instance shared by the cards, accounts and loans monolith. DBA PAN test row: 4111-1111-1111-1111.'
};

export const healthyEvent = {
    component: 'channel-sessions-svc',
    changeType: 'UPDATED',
    attributes: { runtime: 'EKS', database: 'PG-CHANNEL-02' },
    description: 'Routine deployment through ArgoCD; service owns its PostgreSQL schema.'
};

export const mockRules: ScriptedRule[] = [
    {
        name: 'radar-hold',
        tier: 'llm',
        when: 'Cards_Domain_Oracle_DB',
        respond: {
            techRadar: 'HOLD',
            complexityScore: 15,
            isMonolith: true,
            hasDirectDbCoupling: true,
            bypassedCiCd: true,
            rationale: 'Shared Oracle schema across three domains with a manual production change.'
        }
    },
    {
        name: 'radar-adopt',
        tier: 'llm',
        when: 'channel-sessions-svc',
        respond: { techRadar: 'ADOPT', complexityScore: 4, isMonolith: false, hasDirectDbCoupling: false, bypassedCiCd: false }
    }
];
