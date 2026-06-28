import { logger } from '@redbank/shared-core';
import { SchemaGenerator } from './schema_generator';

async function startAgent2() {
    logger.info('Starting agent2-topographer...');
    
    const generator = new SchemaGenerator();
    
    const accountSql = generator.generateAccountSchema();
    const cardSql = generator.generateCardSchema();
    
    logger.info(`Output SQL:\n${accountSql}\n\n${cardSql}`);
}

startAgent2().catch(err => logger.error(`Agent 2 Error: ${err}`));
