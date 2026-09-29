import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RateLimitedError, TokenBucketRateLimiter } from './rate_limit';

describe('TokenBucketRateLimiter', () => {
    it('allows a burst, then refills at the sustained rate', () => {
        let clock = 0;
        const limiter = new TokenBucketRateLimiter({ perMinute: 60, burst: 3, now: () => clock });
        assert.equal(limiter.take('a').allowed, true);
        assert.equal(limiter.take('a').allowed, true);
        assert.deepEqual(limiter.take('a'), { allowed: true, remaining: 0, retryAfterSeconds: 0, limit: 3, perMinute: 60 });
        const refused = limiter.take('a');
        assert.equal(refused.allowed, false);
        assert.equal(refused.retryAfterSeconds, 1, 'one token per second at 60/min');

        clock += 1_000; // one token refilled
        assert.equal(limiter.take('a').allowed, true);
        assert.equal(limiter.take('a').allowed, false);

        clock += 60_000; // capped at the burst, never more
        assert.equal(limiter.take('a').remaining, 2);
    });

    it('keeps callers apart and drops the least recently used bucket beyond maxKeys', () => {
        const limiter = new TokenBucketRateLimiter({ perMinute: 1, burst: 1, maxKeys: 2, now: () => 0 });
        assert.equal(limiter.take('a').allowed, true);
        assert.equal(limiter.take('b').allowed, true);
        assert.equal(limiter.take('a').allowed, false, 'a is exhausted');
        assert.equal(limiter.take('c').allowed, true, 'c gets its own bucket; b (least recently used) is evicted');
        assert.equal(limiter.size, 2);
        assert.equal(limiter.take('b').allowed, true, 'b starts over after eviction');
    });

    it('throws a 429 with Retry-After from assert()', () => {
        const limiter = new TokenBucketRateLimiter({ perMinute: 30, burst: 1, now: () => 0 });
        limiter.assert('k');
        assert.throws(
            () => limiter.assert('k', 'key k'),
            (error: unknown) => {
                assert.ok(error instanceof RateLimitedError);
                assert.equal(error.status, 429);
                assert.equal(error.code, 'RATE_LIMITED');
                assert.equal(error.headers?.['retry-after'], '2');
                assert.equal(error.headers?.['x-ratelimit-limit'], '1');
                assert.match(error.detail ?? '', /key k/);
                return true;
            }
        );
    });
});
