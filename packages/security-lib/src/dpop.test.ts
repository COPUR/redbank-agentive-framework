import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { SignatureInvalidError } from '@redbank/shared-core';
import { computeJwkThumbprint, createDpopProof, InMemoryReplayCache, normaliseHtu, verifyDpopProof, type Jwk } from './dpop';

function ecKeys(namedCurve: 'P-256' | 'P-384' = 'P-256') {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve });
    return { privateKey, publicJwk: publicKey.export({ format: 'jwk' }) as Jwk };
}

const NOW = 1_800_000_000;
const HTU = 'https://gateway.redbank.local/v1/intents';

describe('DPoP (RFC 9449)', () => {
    it('verifies a fresh ES256 proof for the exact method and URL and returns the key thumbprint', async () => {
        const { privateKey, publicJwk } = ecKeys();
        const proof = createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'post', htu: `${HTU}?trace=1#frag`, iat: NOW });

        const verified = await verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: NOW + 5 });

        assert.equal(verified.alg, 'ES256');
        assert.equal(verified.jkt, computeJwkThumbprint(publicJwk));
        assert.equal(verified.iat, NOW);
        assert.ok(verified.jti.length > 0);
    });

    it('supports ES384, RS256, PS256 and EdDSA', async () => {
        const cases: Array<{ alg: 'ES384' | 'RS256' | 'PS256' | 'EdDSA'; keys: () => { privateKey: import('node:crypto').KeyObject; publicJwk: Jwk } }> = [
            { alg: 'ES384', keys: () => ecKeys('P-384') },
            {
                alg: 'RS256',
                keys: () => {
                    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
                    return { privateKey, publicJwk: publicKey.export({ format: 'jwk' }) as Jwk };
                }
            },
            {
                alg: 'PS256',
                keys: () => {
                    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
                    return { privateKey, publicJwk: publicKey.export({ format: 'jwk' }) as Jwk };
                }
            },
            {
                alg: 'EdDSA',
                keys: () => {
                    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
                    return { privateKey, publicJwk: publicKey.export({ format: 'jwk' }) as Jwk };
                }
            }
        ];
        for (const testCase of cases) {
            const { privateKey, publicJwk } = testCase.keys();
            const proof = createDpopProof({ privateKey, publicJwk, alg: testCase.alg, htm: 'POST', htu: HTU, iat: NOW });
            const verified = await verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: NOW });
            assert.equal(verified.alg, testCase.alg);
        }
    });

    it('rejects proofs for another method or URL, stale proofs, replays and tampering', async () => {
        const { privateKey, publicJwk } = ecKeys();
        const proof = createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: HTU, iat: NOW, jti: 'jti-1' });

        await assert.rejects(verifyDpopProof({ proof, htm: 'GET', htu: HTU, nowSeconds: NOW }), /htm/);
        await assert.rejects(verifyDpopProof({ proof, htm: 'POST', htu: 'https://gateway.redbank.local/v1/other', nowSeconds: NOW }), /htu/);
        await assert.rejects(verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: NOW + 301 }), /expired/);

        const replay = new InMemoryReplayCache(() => NOW);
        await verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: NOW, replayCache: replay });
        await assert.rejects(verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: NOW, replayCache: replay }), /replayed/);

        const [header, payload, signature] = proof.split('.');
        const tamperedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), htm: 'GET' })).toString('base64url');
        await assert.rejects(verifyDpopProof({ proof: `${header}.${tamperedPayload}.${signature}`, htm: 'GET', htu: HTU, nowSeconds: NOW }), /signature is invalid/);

        const other = ecKeys();
        const forged = createDpopProof({ privateKey: other.privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: HTU, iat: NOW });
        await assert.rejects(verifyDpopProof({ proof: forged, htm: 'POST', htu: HTU, nowSeconds: NOW }), /signature is invalid/);
    });

    it('rejects structural violations: wrong typ, private key material, disallowed alg, key/alg mismatch', async () => {
        const { privateKey, publicJwk } = ecKeys();
        const good = createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: HTU, iat: NOW });
        const [, payload, signature] = good.split('.');
        const withHeader = (header: Record<string, unknown>) => `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${payload}.${signature}`;

        await assert.rejects(verifyDpopProof({ proof: withHeader({ typ: 'JWT', alg: 'ES256', jwk: publicJwk }), htm: 'POST', htu: HTU, nowSeconds: NOW }), /typ/);
        await assert.rejects(verifyDpopProof({ proof: withHeader({ typ: 'dpop+jwt', alg: 'HS256', jwk: publicJwk }), htm: 'POST', htu: HTU, nowSeconds: NOW }), /not accepted/);
        await assert.rejects(verifyDpopProof({ proof: withHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: { ...publicJwk, d: 'secret' } }), htm: 'POST', htu: HTU, nowSeconds: NOW }), /private key/);
        await assert.rejects(verifyDpopProof({ proof: withHeader({ typ: 'dpop+jwt', alg: 'RS256', jwk: publicJwk }), htm: 'POST', htu: HTU, nowSeconds: NOW }), /does not match alg/);
        await assert.rejects(verifyDpopProof({ proof: 'not.a.jwt.at.all', htm: 'POST', htu: HTU }), SignatureInvalidError);
        await assert.rejects(verifyDpopProof({ proof: good, htm: 'POST', htu: HTU, nowSeconds: NOW, allowedAlgorithms: ['EdDSA'] }), /not accepted/);
    });

    it('binds proofs to access tokens and server nonces when requested', async () => {
        const { privateKey, publicJwk } = ecKeys();
        const bound = createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: HTU, iat: NOW, accessToken: 'token-123', nonce: 'n-1' });
        const ok = await verifyDpopProof({ proof: bound, htm: 'POST', htu: HTU, nowSeconds: NOW, accessToken: 'token-123', expectedNonce: 'n-1' });
        assert.ok(ok.jkt);
        await assert.rejects(verifyDpopProof({ proof: bound, htm: 'POST', htu: HTU, nowSeconds: NOW, accessToken: 'token-999' }), /ath/);
        await assert.rejects(verifyDpopProof({ proof: bound, htm: 'POST', htu: HTU, nowSeconds: NOW, expectedNonce: 'n-2' }), /nonce/);
    });

    it('rejects replays at the very edge of the freshness window and reports malformed segments cleanly', async () => {
        const { privateKey, publicJwk } = ecKeys();
        const proof = createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: HTU, iat: NOW, jti: 'edge' });
        let clock = NOW;
        const replay = new InMemoryReplayCache(() => clock);
        await verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: clock, replayCache: replay });
        clock = NOW + 300; // still inside |now - iat| <= 300
        await assert.rejects(verifyDpopProof({ proof, htm: 'POST', htu: HTU, nowSeconds: clock, replayCache: replay }), /replayed/);

        const [, payload, signature] = proof.split('.');
        const nullHeader = `${Buffer.from('null').toString('base64url')}.${payload}.${signature}`;
        await assert.rejects(verifyDpopProof({ proof: nullHeader, htm: 'POST', htu: HTU, nowSeconds: NOW }), SignatureInvalidError);
        const badHtu = createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: 'not a url', iat: NOW });
        await assert.rejects(verifyDpopProof({ proof: badHtu, htm: 'POST', htu: HTU, nowSeconds: NOW }), /htu/);
    });

    it('computes RFC 7638 thumbprints and normalises htu', () => {
        // Example key from RFC 7638 §3.1.
        const rfcKey: Jwk = {
            kty: 'RSA',
            n: '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw',
            e: 'AQAB'
        };
        assert.equal(computeJwkThumbprint(rfcKey), 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs');
        assert.equal(normaliseHtu('https://gateway.redbank.local/v1/intents?x=1#y'), 'https://gateway.redbank.local/v1/intents');
        assert.throws(() => computeJwkThumbprint({ kty: 'oct', k: 'x' }), SignatureInvalidError);
    });
});
