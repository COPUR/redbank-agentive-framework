import { logger } from '@redbank/shared-core';
import { app } from './routes';

const PORT = process.env.PORT || 8000;

app.listen(PORT, () => {
    logger.info(`=========================================`);
    logger.info(`RedBank API Gateway (Express) started on port ${PORT}`);
    logger.info(`Listening for FAPI2 compliant routes...`);
    logger.info(`=========================================`);
});
