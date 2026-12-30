import { describe, it, expect, vi } from "vitest";
import {
  withIdempotency,
  fingerprint,
  IdempotencyInProgressError,
  IdempotencyFingerprintMismatchError,
  IdempotencyResultNotStoredError,
  MemoryIdempotencyStore,
} from "../src/index.js";

describe("withIdempotency", () => {
  it("runs fn once, replays the stored result on retry", async () => {
    const store = new MemoryIdempotencyStore();
    const fn = vi.fn(async () => ({ chargeId: "ch_1" }));

    const first = await withIdempotency("k1", fn, { store });
    const second = await withIdempotency("k1", fn, { store });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ value: { chargeId: "ch_1" }, replayed: false });
    expect(second).toEqual({ value: { chargeId: "ch_1" }, replayed: true });
  });

  it("collapses concurrent same-key calls to a single execution", async () => {
    const store = new MemoryIdempotencyStore();
    let running = 0;
    let maxConcurrent = 0;
    const fn = vi.fn(async () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return "ok";
    });

    // One winner runs; the other waits for it and replays.
    const [a, b] = await Promise.all([
      withIdempotency("dup", fn, { store, waitRetries: 10, waitIntervalMs: 5 }),
      withIdempotency("dup", fn, { store, waitRetries: 10, waitIntervalMs: 5 }),
    ]);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);
    expect(a.value).toBe("ok");
    expect(b.value).toBe("ok");
    expect([a.replayed, b.replayed].filter(Boolean)).toHaveLength(1); // exactly one replay
  });

  it("fails fast with IdempotencyInProgressError when not waiting", async () => {
    const store = new MemoryIdempotencyStore();
    // Manually leave an in_progress claim.
    await store.claim("busy", Date.now());
    await expect(
      withIdempotency("busy", async () => "x", { store }),
    ).rejects.toBeInstanceOf(IdempotencyInProgressError);
  });

  it("releases the claim when fn throws, so a retry can run", async () => {
    const store = new MemoryIdempotencyStore();
    await expect(
      withIdempotency(
        "k",
        async () => {
          throw new Error("boom");
        },
        { store },
      ),
    ).rejects.toThrow("boom");

    // Key is free again — a retry executes.
    const retry = await withIdempotency("k", async () => "recovered", {
      store,
    });
    expect(retry).toEqual({ value: "recovered", replayed: false });
  });

  it("does not run fn again when the result could not be saved", async () => {
    const store = new MemoryIdempotencyStore();
    const down = new Error("store down");
    vi.spyOn(store, "complete").mockRejectedValue(down);
    const charge = vi.fn(async () => "ch_1");

    const err = await withIdempotency("k", charge, { store }).catch((e) => e);
    expect(err).toBeInstanceOf(IdempotencyResultNotStoredError);
    expect(err).toMatchObject({ value: "ch_1", cause: down });

    await expect(withIdempotency("k", charge, { store })).rejects.toThrow(
      IdempotencyInProgressError,
    );
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it("does not run fn again when the result cannot be serialized", async () => {
    const store = new MemoryIdempotencyStore();
    const fn = vi.fn(async () => 1n);
    await expect(withIdempotency("k", fn, { store })).rejects.toThrow(
      IdempotencyResultNotStoredError,
    );
    await expect(withIdempotency("k", fn, { store })).rejects.toThrow(
      IdempotencyInProgressError,
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("replays a function that returns nothing", async () => {
    const store = new MemoryIdempotencyStore();
    const send = vi.fn(async () => {});
    await withIdempotency("k", send, { store });
    const again = await withIdempotency("k", send, { store });
    expect(again).toEqual({ value: undefined, replayed: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("expires records after ttl so the key can be reused", async () => {
    let t = 1000;
    const store = new MemoryIdempotencyStore(100); // 100ms ttl
    const r1 = await withIdempotency("k", async () => "first", {
      store,
      now: () => t,
    });
    expect(r1.replayed).toBe(false);

    t += 50;
    const r2 = await withIdempotency("k", async () => "second", {
      store,
      now: () => t,
    });
    expect(r2).toEqual({ value: "first", replayed: true }); // still fresh

    t += 100; // now past ttl
    const r3 = await withIdempotency("k", async () => "third", {
      store,
      now: () => t,
    });
    expect(r3).toEqual({ value: "third", replayed: false }); // expired → re-runs
  });

  it("rejects a key reused with a different request fingerprint", async () => {
    const store = new MemoryIdempotencyStore();
    const charge = vi.fn(async () => ({ chargeId: "ch_1" }));

    const first = await withIdempotency("key-A", charge, {
      store,
      fingerprint: fingerprint({ amount: 1000, currency: "usd" }),
    });
    expect(first.replayed).toBe(false);

    // Same key, different payload → must fail loudly, not replay the $10 charge.
    await expect(
      withIdempotency("key-A", charge, {
        store,
        fingerprint: fingerprint({ amount: 9999, currency: "usd" }),
      }),
    ).rejects.toBeInstanceOf(IdempotencyFingerprintMismatchError);
    expect(charge).toHaveBeenCalledTimes(1);

    // Same key, same payload (retry) → replays cleanly.
    const retry = await withIdempotency("key-A", charge, {
      store,
      fingerprint: fingerprint({ amount: 1000, currency: "usd" }),
    });
    expect(retry).toEqual({ value: { chargeId: "ch_1" }, replayed: true });
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it("fingerprint is key-order independent and distinguishes different values", () => {
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
    expect(fingerprint({ a: 1, b: { c: 3, d: 4 } })).toBe(
      fingerprint({ b: { d: 4, c: 3 }, a: 1 }),
    );
    expect(fingerprint({ amount: 1000 })).not.toBe(
      fingerprint({ amount: 1001 }),
    );
    expect(fingerprint([1, 2, 3])).not.toBe(fingerprint([3, 2, 1]));
    expect(fingerprint("10")).not.toBe(fingerprint(10));
  });

  it("supports custom serialize/deserialize", async () => {
    const store = new MemoryIdempotencyStore();
    const opts = {
      store,
      serialize: (v: Date) => v.toISOString(),
      deserialize: (r: string) => new Date(r),
    };
    const d = new Date("2026-06-12T00:00:00.000Z");
    await withIdempotency("k", async () => d, opts);
    const replay = await withIdempotency("k", async () => new Date(), opts);
    expect(replay.value.toISOString()).toBe(d.toISOString());
    expect(replay.replayed).toBe(true);
  });
});

describe("fingerprint — values that must not silently collide", () => {
  it("distinguishes payloads that differ only by a Date", () => {
    // Regression: a Date has no own enumerable keys, so a naive canonicalizer
    // turns every Date into `{}` — two different scheduled charges would share
    // a fingerprint and the guard would replay the wrong one.
    const a = fingerprint({
      amount: 1000,
      scheduledAt: new Date("2026-01-01"),
    });
    const b = fingerprint({
      amount: 1000,
      scheduledAt: new Date("2026-12-31"),
    });
    expect(a).not.toBe(b);
    // ...and matches the JSON representation, so a serialized retry still hits.
    expect(a).toBe(
      fingerprint({ amount: 1000, scheduledAt: "2026-01-01T00:00:00.000Z" }),
    );
  });

  it("distinguishes Map, Set and a plain object", () => {
    const m = fingerprint(new Map([["a", 1]]));
    const s = fingerprint(new Set([1, 2]));
    const o = fingerprint({});
    expect(new Set([m, s, o]).size).toBe(3);
    expect(fingerprint(new Map([["a", 1]]))).not.toBe(
      fingerprint(new Map([["a", 2]])),
    );
    // Insertion order must not matter.
    expect(
      fingerprint(
        new Map([
          ["a", 1],
          ["b", 2],
        ]),
      ),
    ).toBe(
      fingerprint(
        new Map([
          ["b", 2],
          ["a", 1],
        ]),
      ),
    );
  });

  it("distinguishes a class instance from an identical plain object", () => {
    class Charge {
      constructor(public amount: number) {}
    }
    expect(fingerprint(new Charge(1000))).not.toBe(
      fingerprint({ amount: 1000 }),
    );
  });

  it("the guard actually fires for a Date-bearing payload", async () => {
    const store = new MemoryIdempotencyStore();
    const charge = vi.fn(async () => ({ chargeId: "ch_1" }));
    await withIdempotency("date-key", charge, {
      store,
      fingerprint: fingerprint({ amount: 1000, at: new Date("2026-01-01") }),
    });
    await expect(
      withIdempotency("date-key", charge, {
        store,
        fingerprint: fingerprint({ amount: 1000, at: new Date("2026-12-31") }),
      }),
    ).rejects.toBeInstanceOf(IdempotencyFingerprintMismatchError);
    expect(charge).toHaveBeenCalledTimes(1);
  });
});

describe("MemoryIdempotencyStore memory bounds", () => {
  it("evicts expired records instead of growing forever", async () => {
    // Idempotency keys are unique per request, so expired records are never
    // re-claimed — without an eviction sweep the map grows without bound.
    const store = new MemoryIdempotencyStore(100, 50); // 100ms ttl, sweep every 50
    let t = 0;
    for (let i = 0; i < 1000; i++) {
      t += 1000; // each key is well past the ttl by the next iteration
      await withIdempotency(`k${i}`, async () => i, { store, now: () => t });
    }
    expect(store.size).toBeLessThan(60); // ~one sweep interval of live records
  });

  it("keeps records that are still within the ttl", async () => {
    const store = new MemoryIdempotencyStore(60_000, 10);
    for (let i = 0; i < 100; i++) {
      await withIdempotency(`k${i}`, async () => i, { store, now: () => 1000 });
    }
    expect(store.size).toBe(100);
    expect(store.sweep(1000 + 60_000)).toBe(100);
    expect(store.size).toBe(0);
  });
});

describe("concurrent fail-fast", () => {
  it("a real concurrent loser fails fast with IdempotencyInProgressError", async () => {
    const store = new MemoryIdempotencyStore();
    const fn = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return "ok";
    });
    const results = await Promise.allSettled([
      withIdempotency("race", fn, { store }),
      withIdempotency("race", fn, { store }),
    ]);
    expect(fn).toHaveBeenCalledTimes(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      IdempotencyInProgressError,
    );
  });
});
