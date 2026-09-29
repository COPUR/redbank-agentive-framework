import type { ActivityHandlers, Runtime } from '@redbank/shared-core';
import { ActivityRegistry } from '@redbank/shared-core';
import { IngestionAgent } from './agent';
import { JamaConnector, SimulatedJamaApi, type JamaApi } from './jama_connector';
import { JamaRestApi } from './jama_rest_api';

/** Jama REST in live mode when configured; otherwise the simulated API (with a warning in live mode). */
export function selectJamaApi(runtime: Runtime): JamaApi {
    const { jama } = runtime.config.integrations;
    if (runtime.config.mode === 'live' && jama) return new JamaRestApi({ ...jama, fetchImpl: runtime.fetchImpl, logger: runtime.logger });
    if (runtime.config.mode === 'live') runtime.logger.warn('[Agent 1] Live mode without JAMA_* configuration: traceability rows go to the simulated Jama API.');
    return new SimulatedJamaApi();
}

/**
 * Activities Agent 1 offers to the orchestrator (`AGENT_MODE=serve`).
 *
 *   agent1.ingest   Jira PRD webhook → domain inference → Jama RTM row
 */
export function createActivities(runtime: Runtime): ActivityHandlers {
    const jama = new JamaConnector(selectJamaApi(runtime), runtime.logger);
    const agent = new IngestionAgent({ cognitive: runtime.cognitive, jama, events: runtime.events, logger: runtime.logger });
    return new ActivityRegistry('agent1')
        .add('ingest', async (ctx) => {
            const result = await agent.run(ctx.input);
            return { ticketId: result.ticketId, inference: result.inference, rtm: result.rtm, piiRedacted: result.piiRedacted, costUsd: result.costUsd, cached: result.cached };
        })
        .toHandlers();
}
