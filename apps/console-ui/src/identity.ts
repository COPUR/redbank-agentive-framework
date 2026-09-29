import type { IncomingHttpHeaders } from 'node:http';
import { header } from '@redbank/shared-core';

/**
 * Who is deciding. The console sits behind the ingress; in live mode an
 * identity-aware proxy (OIDC) authenticates the person and forwards their
 * identity in a header. The console never authenticates humans itself:
 *
 *   - `trustProxyAuth` on: the header is the identity and the decision's evidence is
 *     `console-sso`, verified — the orchestrator accepts it in live mode.
 *   - off (development, mock mode): the header, or a development user, is used as a
 *     label and the evidence is *unverified*; a live orchestrator converts such a
 *     decision into a denial, which is the safe failure.
 */
export interface IdentityOptions {
    /** Lower-case header name (`x-forwarded-user`). */
    userHeader: string;
    trustProxyAuth: boolean;
    /** Second header with the display name or e-mail, when the proxy sets one. */
    emailHeader?: string;
    developmentUser?: string;
}

export interface ConsoleUser {
    id: string;
    email?: string;
    /** True when the identity came from the trusted proxy header. */
    verified: boolean;
    source: 'proxy' | 'development' | 'header-untrusted';
}

const IDENTITY = /^[A-Za-z0-9@._+-]{1,200}$/;

export function resolveUser(headers: IncomingHttpHeaders, options: IdentityOptions): ConsoleUser | undefined {
    const raw = header(headers, options.userHeader)?.trim();
    const email = options.emailHeader ? header(headers, options.emailHeader)?.trim() : undefined;
    if (raw && IDENTITY.test(raw)) {
        return { id: raw, email: email && IDENTITY.test(email) ? email : undefined, verified: options.trustProxyAuth, source: options.trustProxyAuth ? 'proxy' : 'header-untrusted' };
    }
    if (options.trustProxyAuth) return undefined; // behind the proxy, no header means no user
    return { id: options.developmentUser ?? 'dev.user', verified: false, source: 'development' };
}
