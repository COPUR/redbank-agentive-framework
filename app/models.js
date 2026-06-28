/**
 * Models Component
 * Low-level API specs validation models (using Zod).
 */
import { z } from 'zod';

export const AccountSchema = z.object({
    account_id: z.string(),
    balance: z.number()
});

export const CardAuthorizationSchema = z.object({
    card_id: z.string(),
    amount: z.number()
});
