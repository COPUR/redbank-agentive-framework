import type { ActivityHandlers, Runtime } from '@redbank/shared-core';
import { ActivityRegistry, halted } from '@redbank/shared-core';
import { createSecurityRuntime } from '@redbank/security-lib';
import { ScoperAgent } from './agent';
import { TraGenerator } from './tra_generator';

/**
 * Activities Agent 3 offers to the orchestrator (`AGENT_MODE=serve`).
 *
 *   agent3.scanDesign   LLD submission → compliance verdict; any violation HALTS the workflow
 *                       (the Targeted Risk Analysis and any kill-switch incident are published
 *                       on the incidents topic and summarised in the halt reason)
 */
export function createActivities(runtime: Runtime): ActivityHandlers {
    const security = createSecurityRuntime(runtime, { useLlmGuard: false });
    const agent = new ScoperAgent({ cognitive: runtime.cognitive, tra: new TraGenerator(runtime.logger), killSwitch: security.killSwitch, events: runtime.events, logger: runtime.logger, corpus: runtime.regulatory });
    return new ActivityRegistry('agent3')
        .add('scanDesign', async (ctx) => {
            const result = await agent.run(ctx.input);
            if (result.haltPipeline && result.tra) {
                return halted(
                    `${result.lldId}: ${result.tra.codes.join(', ')} (${result.tra.riskIdentifier}, severity ${result.tra.severity})` +
                        (result.incident ? `; kill switch ${result.incident.neutralised ? 'neutralised' : 'partially contained'} ${result.incident.target.agentId} (incident ${result.incident.incidentId})` : '') +
                        '; GitOps deployment halted'
                );
            }
            return { lldId: result.lldId, verdict: result.verdict, haltPipeline: false, tra: null, costUsd: result.costUsd };
        })
        .toHandlers();
}
