import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Redis } from "ioredis";
import { createClient } from "redis";
import {
  IdempotencyFingerprintMismatchError,
  RateLimiter,
  RedisIdempotencyStore,
  RedisRateLimitStore,
  withIdempotency,
  type RedisEval,
} from "../src/index.js";

// Needs a real Redis. CI sets REDIS_URL; without it these tests are skipped.
const url = process.env.REDIS_URL;
const ns = `idemkit-test:${process.pid}:`;

describe.skipIf(!url)("Redis stores", () => {
  const io = new Redis(url ?? "", { lazyConnect: true });
  const node = createClient({ url: url ?? "redis://localhost" });
  const viaIoredis: RedisEval = (script, keys, args) =>
    io.eval(script, keys.length, ...keys, ...args);
  const viaNodeRedis: RedisEval = async (script, keys, args) => {
    if (!node.isOpen) await node.connect();
    return node.eval(script, { keys, arguments: args });
  };

  const clean = async () => {
    const keys = await io.keys(`${ns}*`);
    if (keys.length) await io.del(...keys);
  };
  beforeEach(clean);
  afterAll(async () => {
    await clean();
    io.disconnect();
    if (node.isOpen) await node.close();
  });

  for (const [client, run] of [
    ["ioredis", viaIoredis],
    ["node-redis", viaNodeRedis],
  ] as const) {
    describe(client, () => {
      const store = () => new RedisIdempotencyStore(run, 60_000, ns);

      it("20 concurrent calls from separate stores run fn once", async () => {
        const fn = vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 30));
          return { id: "ch_1" };
        });
        const results = await Promise.all(
          Array.from({ length: 20 }, () =>
            withIdempotency("k", fn, {
              store: store(),
              waitRetries: 100,
              waitIntervalMs: 10,
            }),
          ),
        );
        expect(fn).toHaveBeenCalledTimes(1);
        expect(results.every((r) => r.value.id === "ch_1")).toBe(true);
        expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      });

      it("keeps the fingerprint after completion", async () => {
        await withIdempotency("k", async () => 1, {
          store: store(),
          fingerprint: "a",
        });
        await expect(
          withIdempotency("k", async () => 2, {
            store: store(),
            fingerprint: "b",
          }),
        ).rejects.toThrow(IdempotencyFingerprintMismatchError);
      });

      it("release frees a claim but never a completed key", async () => {
        const s = store();
        expect(await s.claim("k", 1)).toBeNull();
        await s.release("k");
        expect(await s.claim("k", 2)).toBeNull();
        await s.complete("k", "1", 3);
        await s.release("k");
        expect(await s.get("k")).toEqual({
          status: "completed",
          result: "1",
          createdAt: 3,
        });
      });

      it("every key expires", async () => {
        const s = store();
        await s.claim("k", 1);
        expect(await io.pttl(`${ns}k`)).toBeGreaterThan(0);
        await s.complete("k", "1", 2);
        expect(await io.pttl(`${ns}k`)).toBeGreaterThan(0);
      });

      it("rate limit holds across stores in the same millisecond, then slides", async () => {
        let now = 1_000;
        const limiter = () =>
          new RateLimiter({
            store: new RedisRateLimitStore(run, ns),
            limit: 5,
            windowMs: 1_000,
            now: () => now,
          });
        const hits = await Promise.all(
          Array.from({ length: 12 }, () => limiter().check("ip")),
        );
        expect(hits.filter((h) => h.allowed)).toHaveLength(5);
        expect(hits.at(-1)).toMatchObject({ allowed: false, resetAt: 2_000 });
        now = 1_999;
        expect((await limiter().check("ip")).allowed).toBe(false);
        now = 2_000;
        expect((await limiter().check("ip")).allowed).toBe(true);
      });
    });
  }
});
