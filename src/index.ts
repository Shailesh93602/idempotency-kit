/**
 * idempotency-kit — make write endpoints retry-safe and abuse-resistant.
 *
 * - withIdempotency: run an operation at most once per key (Stripe pattern).
 * - RateLimiter: sliding-window rate limiting.
 *
 * Both use a tiny pluggable async Store. In-memory and Redis stores are
 * included; implement the same interface for anything else.
 */

export type {
  Clock,
  IdempotencyStatus,
  IdempotencyRecord,
  IdempotencyStore,
  RateLimitDecision,
  RateLimitStore,
} from "./types.js";

export {
  withIdempotency,
  fingerprint,
  IdempotencyInProgressError,
  IdempotencyFingerprintMismatchError,
  IdempotencyResultNotStoredError,
  type WithIdempotencyOptions,
  type IdempotentResult,
} from "./idempotency.js";

export {
  RateLimiter,
  type RateLimiterOptions,
  type RateLimitResult,
} from "./rateLimit.js";

export {
  MemoryIdempotencyStore,
  MemoryRateLimitStore,
} from "./stores/memory.js";

export {
  RedisIdempotencyStore,
  RedisRateLimitStore,
  type RedisEval,
} from "./stores/redis.js";
