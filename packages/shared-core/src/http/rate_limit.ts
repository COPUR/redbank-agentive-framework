import { HttpError } from './errors';

export interface RateLimiterOptions {
    /** Sustained rate: tokens added per minute. */
    perMinute: number;
    /** Bucket capacity (how many requests may arrive at once); defaults to `perMinute`. */
    burst?: number;
    /** Most idle buckets kept in memory; the least recently used are dropped beyond it. */
    maxKeys?: number;
    now?: () => number;
}

export interface RateLimitDecision {
    allowed: boolean;
    /** Whole tokens left after this request (0 when refused). */
    remaining: number;
    /** Seconds until one token is available again; 0 when allowed. */
    retryAfterSeconds: number;
    /** Burst capacity. */
    limit: number;
    /** Sustained rate. */
    perMinute: number;
}

/** 429 with the `Retry-After` the client should honour. */
export class RateLimitedError extends HttpError {
    constructor(readonly decision: RateLimitDecision, scope: string) {
        super(429, 'RATE_LIMITED', `Rate limit exceeded for ${scope} (${decision.perMinute} request(s) per minute, burst ${decision.limit}); retry in ${decision.retryAfterSeconds}s.`, undefined, {
            'retry-after': String(decision.retryAfterSeconds),
            'x-ratelimit-limit': String(decision.limit),
            'x-ratelimit-remaining': '0'
        });
    }
}

interface Bucket {
    tokens: number;
    updatedAt: number;
}

/**
 * Token bucket per key (client key thumbprint, source address, channel), in
 * memory: one bucket per gateway replica is the intended granularity — the
 * limit protects each replica's downstream (prompt guard, orchestrator), and the
 * ingress in front of the replicas enforces the global quota.
 */
export class TokenBucketRateLimiter {
    private readonly buckets = new Map<string, Bucket>();
    private readonly perMinute: number;
    private readonly perMs: number;
    private readonly capacity: number;
    private readonly maxKeys: number;
    private readonly now: () => number;

    constructor(options: RateLimiterOptions) {
        if (!(options.perMinute > 0)) throw new Error('perMinute must be positive');
        this.perMinute = options.perMinute;
        this.perMs = options.perMinute / 60_000;
        this.capacity = Math.max(1, options.burst ?? options.perMinute);
        this.maxKeys = options.maxKeys ?? 10_000;
        this.now = options.now ?? (() => Date.now());
    }

    /** Takes one token for `key`; the decision says whether the request may proceed. */
    take(key: string): RateLimitDecision {
        const now = this.now();
        let bucket = this.buckets.get(key);
        if (!bucket) {
            bucket = { tokens: this.capacity, updatedAt: now };
            this.evictIfNeeded();
        } else {
            bucket.tokens = Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.updatedAt) * this.perMs);
            bucket.updatedAt = now;
            this.buckets.delete(key); // re-insert so the map stays in least-recently-used order
        }
        this.buckets.set(key, bucket);
        if (bucket.tokens >= 1) {
            bucket.tokens -= 1;
            return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSeconds: 0, limit: this.capacity, perMinute: this.perMinute };
        }
        const waitMs = (1 - bucket.tokens) / this.perMs;
        return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1_000)), limit: this.capacity, perMinute: this.perMinute };
    }

    /** Throws `RateLimitedError` when `key` is over its limit. */
    assert(key: string, scope = key): RateLimitDecision {
        const decision = this.take(key);
        if (!decision.allowed) throw new RateLimitedError(decision, scope);
        return decision;
    }

    get size(): number {
        return this.buckets.size;
    }

    private evictIfNeeded(): void {
        while (this.buckets.size >= this.maxKeys) {
            const oldest = this.buckets.keys().next();
            if (oldest.done) return;
            this.buckets.delete(oldest.value);
        }
    }
}
