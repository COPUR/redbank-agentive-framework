import { logger } from './index';

export class HitlManager {
    /**
     * Suspends agent execution and requests explicit human review.
     * Simulates sending a slack message/Jira ticket for CAB sign-off.
     */
    public static async requestHumanApproval(context: string, riskLevel: 'HIGH' | 'CRITICAL'): Promise<boolean> {
        logger.info(`=======================================================`);
        logger.warn(`[HITL INTERCEPT] HUMAN-IN-THE-LOOP AUTHORIZATION REQUIRED`);
        logger.warn(`Risk Level: ${riskLevel}`);
        logger.warn(`Context: ${context}`);
        logger.info(`Action: Suspending thread and dispatching approval request to Slack Channel #architecture-cab...`);
        logger.info(`=======================================================`);
        
        // Simulating the thread waiting for an async webhook callback from a human clicking "Approve"
        return new Promise((resolve) => {
            setTimeout(() => {
                logger.info(`[HITL INTERCEPT] Human Lead Architect has clicked [APPROVED] via Slack.`);
                logger.info(`[HITL INTERCEPT] Thread resumed. Proceeding with execution.`);
                resolve(true);
            }, 3000); // Wait 3 seconds to simulate human delay
        });
    }
}
