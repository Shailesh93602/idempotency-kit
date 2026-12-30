import type {
  IdempotencyRecord,
  IdempotencyStatus,
  IdempotencyStore,
  RateLimitDecision,
  RateLimitStore,
} from "../types.js";

/**
 * Runs a Lua script on Redis. This one function is all the stores need, so the
 * package depends on no Redis client:
 *
 *   // ioredis
 *   const run = (script, keys, args) =>
 *     redis.eval(script, keys.length, ...keys, ...args);
 *
 *   // node-redis
 *   const run = (script, keys, args) =>
 *     client.eval(script, { keys, arguments: args });
 */
export type RedisEval = (
  script: string,
  keys: string[],
  args: string[],
) => Promise<unknown>;

// HMGET gives nil for a missing field, so an existing record always comes back
// as a 4-item array and a fresh claim as nil.
const CLAIM = `
local rec = redis.call('HMGET', KEYS[1], 'status', 'createdAt', 'result', 'fingerprint')
if rec[1] then return rec end
redis.call('HSET', KEYS[1], 'status', 'in_progress', 'createdAt', ARGV[1])
if ARGV[3] == '1' then redis.call('HSET', KEYS[1], 'fingerprint', ARGV[4]) end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return nil`;

const COMPLETE = `
redis.call('HSET', KEYS[1], 'status', 'completed', 'createdAt', ARGV[1], 'result', ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1`;

const RELEASE = `
if redis.call('HGET', KEYS[1], 'status') == 'in_progress' then
  return redis.call('DEL', KEYS[1])
end
return 0`;

const GET = `
local rec = redis.call('HMGET', KEYS[1], 'status', 'createdAt', 'result', 'fingerprint')
if rec[1] then return rec end
return nil`;

const RECORD = `
local now, window, limit = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local count = redis.call('ZCARD', KEYS[1])
local allowed = 0
if count < limit then
  redis.call('ZADD', KEYS[1], now, ARGV[4])
  redis.call('PEXPIRE', KEYS[1], window)
  allowed = 1
  count = count + 1
end
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return {allowed, count, oldest[2] or ''}`;

function toRecord(reply: unknown): IdempotencyRecord | null {
  if (!Array.isArray(reply)) return null;
  const [status, createdAt, result, fingerprint] = reply as (string | null)[];
  const rec: IdempotencyRecord = {
    status: status as IdempotencyStatus,
    createdAt: Number(createdAt),
  };
  if (result != null) rec.result = result;
  if (fingerprint != null) rec.fingerprint = fingerprint;
  return rec;
}

/**
 * Idempotency store on Redis, for more than one process. Each step is a single
 * Lua script on a single key, so it is atomic and safe on Redis Cluster.
 *
 * `ttlMs` is how long a key is remembered. It also decides how long a key stays
 * "in progress" if the process dies while running: nobody knows whether the
 * work happened, so the key is kept, not freed.
 */
export class RedisIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly run: RedisEval,
    private readonly ttlMs = 24 * 60 * 60 * 1000,
    private readonly prefix = "idem:",
  ) {}

  async claim(
    key: string,
    now: number,
    fingerprint?: string,
  ): Promise<IdempotencyRecord | null> {
    return toRecord(
      await this.run(
        CLAIM,
        [this.prefix + key],
        [
          String(now),
          String(this.ttlMs),
          fingerprint === undefined ? "0" : "1",
          fingerprint ?? "",
        ],
      ),
    );
  }

  async complete(key: string, result: string, now: number): Promise<void> {
    await this.run(
      COMPLETE,
      [this.prefix + key],
      [String(now), String(this.ttlMs), result],
    );
  }

  async release(key: string): Promise<void> {
    await this.run(RELEASE, [this.prefix + key], []);
  }

  async get(key: string): Promise<IdempotencyRecord | null> {
    return toRecord(await this.run(GET, [this.prefix + key], []));
  }
}

/** Sliding-window rate limit store on Redis (one sorted set per key). */
export class RedisRateLimitStore implements RateLimitStore {
  private seq = 0;
  // Two hits in the same millisecond, from any process, need different members.
  private readonly id = Math.random().toString(36).slice(2);

  constructor(
    private readonly run: RedisEval,
    private readonly prefix = "rate:",
  ) {}

  async record(
    key: string,
    now: number,
    windowMs: number,
    limit: number,
  ): Promise<RateLimitDecision> {
    const reply = (await this.run(
      RECORD,
      [this.prefix + key],
      [
        String(now),
        String(windowMs),
        String(limit),
        `${now}:${this.id}:${this.seq++}`,
      ],
    )) as [number, number, string];
    return {
      allowed: Number(reply[0]) === 1,
      count: Number(reply[1]),
      oldest: reply[2] === "" ? null : Number(reply[2]),
    };
  }
}
