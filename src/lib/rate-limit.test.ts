import { afterEach, describe, expect, it, vi } from "vitest";
import { rateLimit, reserveCheckoutAttempt } from "./rate-limit";

afterEach(() => { vi.useRealTimers(); });

describe("bounded in-process limits", () => {
  it("keeps the original fixed window after repeated denials", () => {
    vi.useFakeTimers();
    expect(rateLimit("trial:a", 2, 1000)).toEqual({ allowed: true, remaining: 1 });
    expect(rateLimit("trial:a", 2, 1000)).toEqual({ allowed: true, remaining: 0 });
    vi.advanceTimersByTime(999);
    expect(rateLimit("trial:a", 2, 1000)).toEqual({ allowed: false, remaining: 0 });
    vi.advanceTimersByTime(1);
    expect(rateLimit("trial:a", 2, 1000)).toEqual({ allowed: true, remaining: 1 });
  });

  it("caps keys without evicting active counters or crowding out other operations", () => {
    vi.useFakeTimers();
    for (let i = 0; i < 8192; i++) rateLimit(`busy:${i}`, 1, 1000);
    expect(rateLimit("busy:new", 1, 1000).allowed).toBe(false);
    expect(rateLimit("busy:0", 1, 1000).allowed).toBe(false);
    expect(rateLimit("unrelated:new", 1, 1000).allowed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(rateLimit("busy:new", 1, 1000).allowed).toBe(true);
  });
});

describe("checkout limits", () => {
  it("counts pending and completed orders by account, independently of other accounts and guest carts", () => {
    const cart = { id: "original", userId: "buyer" };
    const refund = reserveCheckoutAttempt("order", cart)!;
    for (let i = 0; i < 4; i++) expect(reserveCheckoutAttempt("order", cart)).toBeTypeOf("function");
    expect(reserveCheckoutAttempt("order", { ...cart, id: "replacement" })).toBeNull();
    expect(reserveCheckoutAttempt("order", { ...cart, userId: "another" })).toBeTypeOf("function");
    expect(reserveCheckoutAttempt("order", { id: "buyer", userId: null })).toBeTypeOf("function");
    refund();
    refund();
    expect(reserveCheckoutAttempt("order", cart)).toBeTypeOf("function");
    expect(reserveCheckoutAttempt("order", cart)).toBeNull();
  });

  it("keeps a late failure from refunding an order in a newer window", () => {
    vi.useFakeTimers();
    const guest = { id: "visitor", userId: null };
    const refund = reserveCheckoutAttempt("order", guest)!;
    vi.advanceTimersByTime(600_000);
    for (let i = 0; i < 5; i++) expect(reserveCheckoutAttempt("order", guest)).toBeTypeOf("function");
    refund();
    expect(reserveCheckoutAttempt("order", guest)).toBeNull();
    expect(reserveCheckoutAttempt("order", { ...guest, id: "other" })).toBeTypeOf("function");
    expect(reserveCheckoutAttempt("hold", guest)).toBeTypeOf("function");
  });
});
