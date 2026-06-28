import { logger } from '@redbank/shared-core';
export { Sanitizer } from './sanitizer';
export { SecuritySLM } from './security_slm';
export { KillSwitch } from './kill_switch';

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
