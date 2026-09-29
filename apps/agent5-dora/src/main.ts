import { bootstrapAgent, Topics } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { createActivities, selectIssueTracker, subscribeToCdc } from './activities';
import { DoraAgent } from './agent';
import { DebtCalculator } from './debt_calculator';
import { demoEvent, healthyEvent, mockRules } from './fixtures';

/**
 * Agent 5 entry point. `AGENT_MODE=serve` exposes `agent5.assessTechDebt` and
 * subscribes to the CMDB CDC topic (Kafka REST in live mode) so every change is
 * assessed as it arrives; the demo publishes two events on the in-memory bus and
 * lets the same subscription handle them.
 */
bootstrapAgent({ agentId: 'agent5-dora', mockRules, redactor: Sanitizer.maskPii, activities: createActivities, background: subscribeToCdc }, async (runtime) => {
    const agent = new DoraAgent({
        cognitive: runtime.cognitive,
        debt: new DebtCalculator(runtime.logger),
        issues: selectIssueTracker(runtime),
        events: runtime.events,
        logger: runtime.logger
    });

    const notes: string[] = [];
    await runtime.events.subscribe(Topics.CMDB_CDC, async (event) => {
        const result = await agent.handle(event.payload);
        notes.push(`${result.component}: TDI ${result.debt.tdi} ${result.debt.techRadar}${result.epicKey ? ` → ${result.epicKey}` : ''}`);
    });

    await runtime.events.publish(Topics.CMDB_CDC, 'cmdb.component.changed', healthyEvent, { key: healthyEvent.component });
    await runtime.events.publish(Topics.CMDB_CDC, 'cmdb.component.changed', demoEvent, { key: demoEvent.component });

    return { outcome: 'SUCCESS', notes };
});
