import { bootstrapAgent } from '@redbank/shared-core';
import { createSecurityRuntime, Sanitizer } from '@redbank/security-lib';
import { createActivities } from './activities';
import { ScoperAgent } from './agent';
import { compliantSubmission, demoSubmission, mockRules } from './fixtures';
import { TraGenerator } from './tra_generator';

/** Agent 3 entry point: `AGENT_MODE=demo` scans two designs; `AGENT_MODE=serve` exposes `agent3.scanDesign`. */
bootstrapAgent({ agentId: 'agent3-scoper', mockRules, redactor: Sanitizer.maskPii, activities: createActivities }, async (runtime) => {
    const security = createSecurityRuntime(runtime, { useLlmGuard: false });
    const agent = new ScoperAgent({
        cognitive: runtime.cognitive,
        tra: new TraGenerator(runtime.logger),
        killSwitch: security.killSwitch,
        events: runtime.events,
        logger: runtime.logger,
        corpus: runtime.regulatory
    });

    const compliant = await agent.run(compliantSubmission);
    const violation = await agent.run(demoSubmission);
    if (violation.tra) runtime.logger.info(`Targeted Risk Analysis:\n${JSON.stringify(violation.tra, null, 2)}`);

    return {
        outcome: violation.haltPipeline ? 'HALTED' : 'SUCCESS',
        notes: [
            `${compliant.lldId}: ${compliant.haltPipeline ? 'halted' : 'compliant'}`,
            `${violation.lldId}: ${violation.tra?.codes.join(',') ?? 'compliant'}${violation.incident ? ` → incident ${violation.incident.incidentId}` : ''}`
        ]
    };
});
