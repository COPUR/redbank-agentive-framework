import express, { Request, Response } from 'express';
import { logger, AccountSchema, CardAuthorizationSchema, KafkaManager } from '@redbank/shared-core';
import { verifyDpopSignature } from '@redbank/security-lib';

export const app = express();
app.use(express.json());

const kafka = new KafkaManager('api-gateway');

// Health Check
app.get('/health', (req: Request, res: Response) => {
    res.status(200).json({ status: 'UP', component: 'API Gateway' });
});

// Mock Account Balance Endpoint (Zod Validation)
app.get('/api/v1/accounts/:accountId/balance', async (req: Request, res: Response) => {
    try {
        await verifyDpopSignature(req.headers['dpop'] as string || '');
        
        const validatedParams = AccountSchema.parse({
            accountId: req.params.accountId,
            balance: 500.00 // Mock balance retrieval
        });

        res.status(200).json(validatedParams);
    } catch (err: any) {
        logger.error(`Validation Failed: ${err.message}`);
        res.status(400).json({ error: "Invalid Schema or DPoP Token" });
    }
});

// Card Authorization Endpoint (SAGA Trigger)
app.post('/api/v1/cards/authorize', async (req: Request, res: Response) => {
    try {
        await verifyDpopSignature(req.headers['dpop'] as string || '');
        const payload = CardAuthorizationSchema.parse(req.body);
        
        await kafka.connectProducer();
        await kafka.sendEvent('saga-tx-events', 'TxStarted', {
            txId: `TX-${Date.now()}`,
            accountId: payload.cardId,
            amount: payload.amount
        });

        res.status(202).json({ message: "Authorization queued. SAGA transaction started." });
    } catch (err: any) {
        logger.error(`Validation Failed: ${err.message}`);
        res.status(400).json({ error: "Invalid Schema" });
    }
});
