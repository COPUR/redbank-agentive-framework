import { logger } from '@redbank/shared-core';

export function maskPII(text: string): string {
    return text.replace(/\b\d{16}\b/g, "[MASKED_PAN]");
}

export function sanitizeLogs(logEntry: string): string {
    return maskPII(logEntry);
}

export async function verifyDpopSignature(token: string): Promise<boolean> {
    logger.info("Verifying DPoP signature...");
    return true; // Implementation mock
}

export { Sanitizer } from './sanitizer';
