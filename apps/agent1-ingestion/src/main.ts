import { bootstrapAgent } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { createActivities, selectJamaApi } from './activities';
import { IngestionAgent } from './agent';
import { demoWebhook, mockRules } from './fixtures';
import { JamaConnector } from './jama_connector';
import { registerJiraWebhook } from './webhook';

/**
 * Agent 1 entry point. `AGENT_MODE=demo` (default) runs one ingestion for the
 * demo webhook; `AGENT_MODE=serve` exposes `agent1.ingest` to the orchestrator and
 * receives Jira webhooks on `POST /v1/webhooks/jira` (signed with JIRA_WEBHOOK_SECRET).
 */
bootstrapAgent(
    {
        agentId: 'agent1-ingestion',
        mockRules,
        redactor: Sanitizer.maskPii,
        activities: createActivities,
        routes: (runtime, router) => {
            const jama = new JamaConnector(selectJamaApi(runtime), runtime.logger);
            const agent = new IngestionAgent({ cognitive: runtime.cognitive, jama, events: runtime.events, logger: runtime.logger });
            registerJiraWebhook(router, { agent, logger: runtime.logger, mode: runtime.config.mode, secret: runtime.config.integrations.jiraWebhookSecret });
        },
        describe: (runtime) => ({ jiraWebhook: runtime.config.integrations.jiraWebhookSecret ? 'signed' : runtime.config.mode === 'live' ? 'not configured' : 'unsigned (mock)' })
    },
    async (runtime) => {
        const jama = new JamaConnector(selectJamaApi(runtime), runtime.logger);
        const agent = new IngestionAgent({ cognitive: runtime.cognitive, jama, events: runtime.events, logger: runtime.logger });

        const result = await agent.run(demoWebhook);
        runtime.logger.info(`Traceability matrix:\n${result.matrixJson}`);
        return { outcome: 'SUCCESS', notes: [`RTM ${result.rtm.jamaRequirementId} ${result.rtm.status}`] };
    }
);
