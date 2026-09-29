import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { ConfigError } from '../errors';
import { HttpError } from './errors';

/**
 * Service-to-service authentication for the interim HTTP transport.
 *
 * Inside the mesh the target is SPIFFE identities with mTLS (Istio STRICT); until
 * that is deployed, every internal call carries a shared service token compared
 * in constant time. The token is *required* in live mode; mock mode falls back to
 * a well-known development token so the demos and tests need no configuration.
 */
export const DEV_SERVICE_TOKEN = 'redbank-dev-internal-token';

export interface ServicePrincipal {
    /** Name of the calling service when it identifies itself (`X-RedBank-Service`). */
    service: string;
}

export interface ServiceAuthOptions {
    token: string;
    /** Header carrying the caller's self-declared service name. */
    serviceHeader?: string;
}

export class ServiceAuth {
    private readonly tokenBuffer: Buffer;
    private readonly serviceHeader: string;

    constructor(options: ServiceAuthOptions) {
        if (!options.token || options.token.length < 16) {
            throw new ConfigError('INTERNAL_SERVICE_TOKEN must be at least 16 characters');
        }
        this.tokenBuffer = Buffer.from(options.token, 'utf8');
        this.serviceHeader = (options.serviceHeader ?? 'x-redbank-service').toLowerCase();
    }

    /** Throws `HttpError(401)` unless the request carries the correct bearer token. */
    authenticate(headers: IncomingHttpHeaders): ServicePrincipal {
        const raw = headers.authorization;
        const value = Array.isArray(raw) ? raw[0] : raw;
        const match = value?.match(/^Bearer\s+(.+)$/i);
        if (!match) throw new HttpError(401, 'SERVICE_TOKEN_REQUIRED', 'Internal calls require a bearer service token.');
        const presented = Buffer.from(match[1].trim(), 'utf8');
        if (presented.length !== this.tokenBuffer.length || !timingSafeEqual(presented, this.tokenBuffer)) {
            throw new HttpError(401, 'SERVICE_TOKEN_INVALID');
        }
        const service = headers[this.serviceHeader];
        return { service: (Array.isArray(service) ? service[0] : service) ?? 'unknown-service' };
    }

    /** Headers a caller must send. */
    static headers(token: string, serviceName: string): Record<string, string> {
        return { authorization: `Bearer ${token}`, 'x-redbank-service': serviceName };
    }
}

/**
 * Resolves the service token for a role: the configured value, or in mock mode
 * the development token (with a warning), never a silent default in live mode.
 */
export function resolveServiceToken(configured: string | undefined, mode: 'mock' | 'live', warn?: (message: string) => void): string {
    if (configured) return configured;
    if (mode === 'live') throw new ConfigError('INTERNAL_SERVICE_TOKEN is required in live mode');
    warn?.(`[Service Auth] INTERNAL_SERVICE_TOKEN not set; using the development token (mock mode only).`);
    return DEV_SERVICE_TOKEN;
}

export function generateServiceToken(): string {
    return randomBytes(32).toString('base64url');
}
