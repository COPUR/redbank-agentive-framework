/**
 * Log Sanitizer Component
 * Intercepts diagnostic output streams in real-time to replace plaintext PII.
 */
import { maskPII } from './pii_masker.js';

export function sanitizeLogs(logEntry) {
    return maskPII(logEntry);
}
