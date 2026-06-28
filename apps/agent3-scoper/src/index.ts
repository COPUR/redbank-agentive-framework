import { logger } from '@redbank/shared-core';
import { TraGenerator } from './tra_generator';

async function startAgent3() {
    logger.info('Starting agent3-scoper (Compliance Scoper)...');
    
    const scoper = new TraGenerator();
    
    // Mock LLD Payload with a vulnerability
    const mockLld = {
        service: "CardService",
        databaseQuery: "CDE_DIRECT_ACCESS",
        hasFapi2: false // This will trigger the TRA!
    };
    
    const report = scoper.analyzeLldSecurity(mockLld);
    
    if (report) {
        logger.info(`TRA Report Generated: \n${JSON.stringify(report, null, 2)}`);
        logger.info("Opened tracking sub-task JIRA-COR-401-TRA.");
    }
}

startAgent3().catch(err => logger.error(`Agent 3 Error: ${err}`));
