import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ ip: "", find: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: state.find } } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": state.ip }) }));
vi.mock("next/navigation", () => ({ redirect: (location: string) => { throw new Error(location); } }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/admin-login-challenge", () => ({}));
vi.mock("@/lib/privacy", () => ({}));
import { loginAction } from "./auth";

function attempt(email: string, ip: string) {
  state.ip = ip;
  const form = new FormData();
  form.set("email", email);
  form.set("password", "synthetic-only");
  return loginAction(form);
}

it("applies both limits before account lookup and expires them without extending a lockout", async () => {
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 20; i++) {
      await expect(attempt(i % 2 ? "OWNER@example.test" : "owner@example.test", `192.0.2.${i + 1}`)).rejects.toThrow("error=invalid");
    }
    await expect(attempt("owner@example.test", "192.0.2.21")).rejects.toThrow("error=rate-limit");
    for (let i = 0; i < 10; i++) {
      await expect(attempt(`other${i}@example.test`, "192.0.2.22")).rejects.toThrow("error=invalid");
    }
    await expect(attempt("another@example.test", "192.0.2.22")).rejects.toThrow("error=rate-limit");
    expect(state.find).toHaveBeenCalledTimes(30);
    vi.advanceTimersByTime(15 * 60_000);
    await expect(attempt("owner@example.test", "192.0.2.22")).rejects.toThrow("error=invalid");
  } finally { vi.useRealTimers(); }
});
