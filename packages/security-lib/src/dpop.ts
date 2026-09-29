import {
    constants as cryptoConstants,
    createHash,
    createPrivateKey,
    createPublicKey,
    randomUUID,
    sign as cryptoSign,
    verify as cryptoVerify,
    type KeyObject
} from 'node:crypto';
import { SignatureInvalidError } from '@redbank/shared-core';

/**
 * OAuth 2.0 Demonstrating Proof of Possession (DPoP), RFC 9449.
 *
 * A client signs a short-lived JWT (`typ: dpop+jwt`) with a private key whose
 * public part travels in the JWT header (`jwk`). The gateway verifies that the
 * proof was made for this exact HTTP method and URL, is fresh, has not been
 * replayed (`jti`) and carries a valid signature. The verified key thumbprint
 * (`jkt`, RFC 7638) identifies the caller's key for the rest of the request.
 *
 * Implemented with node:crypto only; no JOSE dependency.
 */
export type DpopAlgorithm = 'ES256' | 'ES384' | 'RS256' | 'PS256' | 'EdDSA';

/**
 * Public JSON Web Key (RFC 7517) as carried in the DPoP header. Structurally compatible with node's `JsonWebKey`,
 * whose index signature (RFC 7517 allows additional members) is mirrored here so the key can be imported as-is.
 */
export interface Jwk {
    [member: string]: unknown;
    kty?: string;
    crv?: string;
    x?: string;
    y?: string;
    n?: string;
    e?: string;
    alg?: string;
    kid?: string;
    use?: string;
    key_ops?: string[];
    ext?: boolean;
    // Private members; their presence makes a DPoP proof invalid.
    d?: string;
    p?: string;
    q?: string;
    dp?: string;
    dq?: string;
    qi?: string;
    k?: string;
}

export const DEFAULT_ALLOWED_ALGORITHMS: readonly DpopAlgorithm[] = ['ES256', 'ES384', 'RS256', 'PS256', 'EdDSA'];

export interface DpopHeader {
    typ: string;
    alg: DpopAlgorithm;
    jwk: Jwk;
}

export interface DpopClaims {
    jti: string;
    htm: string;
    htu: string;
    iat: number;
    /** base64url(SHA-256(access_token)) when the proof is bound to an access token. */
    ath?: string;
    /** Server-provided nonce (RFC 9449 §8), when the server uses them. */
    nonce?: string;
}

export interface JtiReplayCache {
    /** Records `jti`; returns true when it was already present (replay). */
    seen(jti: string, expiresAtSeconds: number): Promise<boolean>;
}

export class InMemoryReplayCache implements JtiReplayCache {
    private readonly entries = new Map<string, number>();
    private lastSweep = Number.NEGATIVE_INFINITY;

    constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

    async seen(jti: string, expiresAtSeconds: number): Promise<boolean> {
        this.sweep();
        if (this.entries.has(jti)) return true;
        this.entries.set(jti, expiresAtSeconds);
        return false;
    }

    /** Expired ids are swept at most once per second, so a busy gateway pays O(1) per verification. */
    private sweep(): void {
        const now = this.now();
        if (now - this.lastSweep < 1) return;
        this.lastSweep = now;
        for (const [jti, expiresAt] of this.entries) {
            if (expiresAt < now) this.entries.delete(jti);
        }
    }

    get size(): number {
        return this.entries.size;
    }
}

export interface VerifyDpopInput {
    /** The value of the `DPoP` request header. */
    proof: string;
    /** HTTP method of the request being protected, e.g. `POST`. */
    htm: string;
    /** Absolute URL of the request (query and fragment are ignored, per RFC 9449 §4.3). */
    htu: string;
    /** When the request also carries an access token, binds the proof to it (`ath`). */
    accessToken?: string;
    expectedNonce?: string;
    nowSeconds?: number;
    /** Accepted clock skew / proof age, default 300 s. */
    maxAgeSeconds?: number;
    replayCache?: JtiReplayCache;
    allowedAlgorithms?: readonly DpopAlgorithm[];
}

export interface DpopVerification {
    /** RFC 7638 SHA-256 thumbprint of the proof key; use as the caller's key identity. */
    jkt: string;
    jti: string;
    iat: number;
    alg: DpopAlgorithm;
    publicKeyJwk: Jwk;
}

export async function verifyDpopProof(input: VerifyDpopInput): Promise<DpopVerification> {
    const parts = input.proof.split('.');
    if (parts.length !== 3) throw new SignatureInvalidError('DPoP proof is not a compact JWS');
    const [encodedHeader, encodedPayload, encodedSignature] = parts;

    const header = decodeJson<Partial<DpopHeader>>(encodedHeader, 'header');
    const claims = decodeJson<Partial<DpopClaims>>(encodedPayload, 'payload');
    if (!isRecord(header)) throw new SignatureInvalidError('DPoP header is not a JSON object');
    if (!isRecord(claims)) throw new SignatureInvalidError('DPoP payload is not a JSON object');

    if (header.typ !== 'dpop+jwt') throw new SignatureInvalidError(`DPoP typ must be 'dpop+jwt' (got '${header.typ}')`);
    const allowed = input.allowedAlgorithms ?? DEFAULT_ALLOWED_ALGORITHMS;
    if (!header.alg || !allowed.includes(header.alg)) throw new SignatureInvalidError(`DPoP alg '${header.alg}' is not accepted`);
    if (!header.jwk || typeof header.jwk !== 'object') throw new SignatureInvalidError('DPoP header has no jwk');
    if ('d' in header.jwk || 'p' in header.jwk || 'q' in header.jwk) throw new SignatureInvalidError('DPoP jwk must not contain private key material');

    if (typeof claims.jti !== 'string' || claims.jti.length === 0) throw new SignatureInvalidError('DPoP proof has no jti');
    if (typeof claims.iat !== 'number') throw new SignatureInvalidError('DPoP proof has no iat');
    if (claims.htm !== input.htm.toUpperCase()) throw new SignatureInvalidError(`DPoP htm '${claims.htm}' does not match request method '${input.htm.toUpperCase()}'`);
    if (typeof claims.htu !== 'string' || safeNormaliseHtu(claims.htu) !== safeNormaliseHtu(input.htu)) {
        throw new SignatureInvalidError('DPoP htu does not match the request URL');
    }

    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    const maxAge = input.maxAgeSeconds ?? 300;
    if (Math.abs(now - claims.iat) > maxAge) throw new SignatureInvalidError('DPoP proof is expired or not yet valid');

    if (input.accessToken !== undefined) {
        const expectedAth = base64url(createHash('sha256').update(input.accessToken).digest());
        if (claims.ath !== expectedAth) throw new SignatureInvalidError('DPoP ath does not match the presented access token');
    }
    if (input.expectedNonce !== undefined && claims.nonce !== input.expectedNonce) {
        throw new SignatureInvalidError('DPoP nonce mismatch');
    }

    let publicKey: KeyObject;
    try {
        publicKey = createPublicKey({ key: header.jwk, format: 'jwk' });
    } catch (error) {
        throw new SignatureInvalidError('DPoP jwk could not be imported', error);
    }
    assertKeyMatchesAlgorithm(publicKey, header.alg);

    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8');
    const signature = base64urlDecode(encodedSignature);
    let valid = false;
    try {
        valid = cryptoVerify(digestFor(header.alg), signingInput, verifyKeyOptions(publicKey, header.alg), signature);
    } catch (error) {
        throw new SignatureInvalidError('DPoP signature could not be verified', error);
    }
    if (!valid) throw new SignatureInvalidError('DPoP signature is invalid');

    // Keep the jti one second beyond the acceptance window so a proof presented at the
    // very edge of the window cannot be replayed after the sweep.
    if (input.replayCache && (await input.replayCache.seen(claims.jti, claims.iat + maxAge + 1))) {
        throw new SignatureInvalidError('DPoP proof replayed (jti already seen)');
    }

    return { jkt: computeJwkThumbprint(header.jwk), jti: claims.jti, iat: claims.iat, alg: header.alg, publicKeyJwk: header.jwk };
}

export interface CreateDpopProofInput {
    privateKey: KeyObject | string;
    publicJwk: Jwk;
    alg: DpopAlgorithm;
    htm: string;
    htu: string;
    accessToken?: string;
    nonce?: string;
    iat?: number;
    jti?: string;
}

/** Produces a DPoP proof. Used by tests, the demo client and any first-party caller. */
export function createDpopProof(input: CreateDpopProofInput): string {
    const header: DpopHeader = { typ: 'dpop+jwt', alg: input.alg, jwk: input.publicJwk };
    const claims: DpopClaims = {
        jti: input.jti ?? randomUUID(),
        htm: input.htm.toUpperCase(),
        htu: input.htu,
        iat: input.iat ?? Math.floor(Date.now() / 1000)
    };
    if (input.accessToken !== undefined) claims.ath = base64url(createHash('sha256').update(input.accessToken).digest());
    if (input.nonce !== undefined) claims.nonce = input.nonce;

    const encodedHeader = base64url(Buffer.from(JSON.stringify(header), 'utf8'));
    const encodedPayload = base64url(Buffer.from(JSON.stringify(claims), 'utf8'));
    const key = typeof input.privateKey === 'string' ? createPrivateKey(input.privateKey) : input.privateKey;
    const signature = cryptoSign(digestFor(input.alg), Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'), signKeyOptions(key, input.alg));
    return `${encodedHeader}.${encodedPayload}.${base64url(signature)}`;
}

/** RFC 7638 JWK thumbprint (SHA-256, base64url) over the required members in lexicographic order. */
export function computeJwkThumbprint(jwk: Jwk): string {
    let members: Record<string, string | undefined>;
    switch (jwk.kty) {
        case 'EC':
            members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
            break;
        case 'RSA':
            members = { e: jwk.e, kty: jwk.kty, n: jwk.n };
            break;
        case 'OKP':
            members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
            break;
        default:
            throw new SignatureInvalidError(`Unsupported JWK key type '${jwk.kty}'`);
    }
    for (const [name, value] of Object.entries(members)) {
        if (typeof value !== 'string') throw new SignatureInvalidError(`JWK is missing required member '${name}'`);
    }
    return base64url(createHash('sha256').update(JSON.stringify(members)).digest());
}

/** Per RFC 9449 §4.3 the htu comparison ignores query and fragment. */
export function normaliseHtu(url: string): string {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
}

function safeNormaliseHtu(url: string): string {
    try {
        return normaliseHtu(url);
    } catch (error) {
        throw new SignatureInvalidError('DPoP htu is not a valid absolute URL', error);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digestFor(alg: DpopAlgorithm): 'sha256' | 'sha384' | null {
    switch (alg) {
        case 'ES384':
            return 'sha384';
        case 'EdDSA':
            return null;
        default:
            return 'sha256';
    }
}

function verifyKeyOptions(key: KeyObject, alg: DpopAlgorithm): KeyObject | { key: KeyObject; dsaEncoding?: 'ieee-p1363'; padding?: number; saltLength?: number } {
    if (alg === 'ES256' || alg === 'ES384') return { key, dsaEncoding: 'ieee-p1363' };
    if (alg === 'PS256') return { key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 };
    return key;
}

function signKeyOptions(key: KeyObject, alg: DpopAlgorithm): KeyObject | { key: KeyObject; dsaEncoding?: 'ieee-p1363'; padding?: number; saltLength?: number } {
    return verifyKeyOptions(key, alg);
}

function assertKeyMatchesAlgorithm(key: KeyObject, alg: DpopAlgorithm): void {
    const type = key.asymmetricKeyType;
    const ok =
        ((alg === 'ES256' || alg === 'ES384') && type === 'ec') ||
        ((alg === 'RS256' || alg === 'PS256') && type === 'rsa') ||
        (alg === 'EdDSA' && type === 'ed25519');
    if (!ok) throw new SignatureInvalidError(`DPoP jwk type '${type}' does not match alg '${alg}'`);
    if (alg === 'ES256' && key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new SignatureInvalidError('ES256 requires a P-256 key');
    if (alg === 'ES384' && key.asymmetricKeyDetails?.namedCurve !== 'secp384r1') throw new SignatureInvalidError('ES384 requires a P-384 key');
    if ((alg === 'RS256' || alg === 'PS256') && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
        throw new SignatureInvalidError('RSA keys for DPoP must be at least 2048 bits');
    }
}

function decodeJson<T>(segment: string, what: string): T {
    try {
        return JSON.parse(base64urlDecode(segment).toString('utf8')) as T;
    } catch (error) {
        throw new SignatureInvalidError(`DPoP ${what} is not valid base64url JSON`, error);
    }
}

export function base64url(data: Buffer): string {
    return data.toString('base64url');
}

export function base64urlDecode(text: string): Buffer {
    return Buffer.from(text, 'base64url');
}
