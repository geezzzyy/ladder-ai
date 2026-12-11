import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Accounts, cleanEmail, TooSoon } from "./accounts.js";

const RULES = { freeDailyKobo: 1000, freeDailyTotalKobo: 2500 };
const T0 = Date.UTC(2026, 11, 11, 9, 0, 0);
function fresh(rules = RULES): { a: Accounts; clock: { now: number } } {
  const clock = { now: T0 };
  return { a: new Accounts(":memory:", rules, () => clock.now), clock };
}
function person(a: Accounts, clock: { now: number }, email: string): { id: string; token: string } {
  clock.now += 61_000;
  const s = a.signIn(email, a.newCode(email));
  if (!s) throw new Error("did not sign in");
  return { id: s.account.id, token: s.token };
}

describe("email addresses", () => {
  it("are tidied, and refused when they could not be one", () => {
    expect(cleanEmail("  Ada@Example.COM ")).toBe("ada@example.com");
    for (const bad of ["", "ada", "ada@", "ada@host", "a b@example.com", "ada@example.com,eve@example.com", "ada@exa mple.com", 5, undefined, `${"a".repeat(250)}@example.com`]) expect(cleanEmail(bad)).toBeUndefined();
  });
});

describe("signing in", () => {
  it("takes the code that was sent, once, and makes the account", () => {
    const { a } = fresh();
    const code = a.newCode("ada@example.com");
    expect(code).toMatch(/^\d{6}$/);
    const first = a.signIn("ada@example.com", code);
    expect(first?.account.email).toBe("ada@example.com");
    expect(a.bySession(first?.token ?? "")?.id).toBe(first?.account.id);
    // A code seen in an inbox later is no use to anyone.
    expect(a.signIn("ada@example.com", code)).toBeUndefined();
  });

  it("gives the same account to the same address next time", () => {
    const { a, clock } = fresh();
    expect(person(a, clock, "ada@example.com").id).toBe(person(a, clock, "ada@example.com").id);
    expect(person(a, clock, "eve@example.com").id).not.toBe(person(a, clock, "ada@example.com").id);
  });

  it("does not take one person's code for another address", () => {
    const { a } = fresh();
    const code = a.newCode("ada@example.com");
    a.newCode("eve@example.com");
    expect(a.signIn("eve@example.com", code)).toBeUndefined();
  });

  it("stops taking guesses after a few misses, even the right one", () => {
    const { a } = fresh();
    const code = a.newCode("ada@example.com");
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i += 1) expect(a.signIn("ada@example.com", wrong)).toBeUndefined();
    expect(a.signIn("ada@example.com", code)).toBeUndefined();
  });

  it("lets a code lapse", () => {
    const { a, clock } = fresh();
    const code = a.newCode("ada@example.com");
    clock.now += 11 * 60_000;
    expect(a.signIn("ada@example.com", code)).toBeUndefined();
  });

  it("will not flood an inbox", () => {
    const { a, clock } = fresh();
    a.newCode("ada@example.com");
    expect(() => a.newCode("ada@example.com")).toThrow(TooSoon);
    for (let i = 0; i < 7; i += 1) { clock.now += 61_000; a.newCode("ada@example.com"); }
    clock.now += 61_000;
    expect(() => a.newCode("ada@example.com")).toThrow(/tomorrow/);
    clock.now += 86_400_000;
    expect(a.newCode("ada@example.com")).toMatch(/^\d{6}$/);
  });

  it("forgets an address that asked for a code and never signed in", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-accounts-"));
    const clock = { now: T0 };
    const a = new Accounts(join(dir, "people.db"), RULES, () => clock.now);
    a.newCode("passerby@example.com");
    clock.now += 86_400_000;
    a.newCode("ada@example.com");
    a.close();
    const db = new DatabaseSync(join(dir, "people.db"));
    expect((db.prepare("SELECT email FROM codes ORDER BY email").all() as { email: string }[]).map((r) => r.email)).toEqual(["ada@example.com"]);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ends a session on signing out, and when it is old", () => {
    const { a, clock } = fresh();
    const one = person(a, clock, "ada@example.com");
    const two = person(a, clock, "ada@example.com");
    a.signOut(one.token);
    expect(a.bySession(one.token)).toBeUndefined();
    expect(a.bySession(two.token)?.id).toBe(two.id);
    clock.now += 31 * 86_400_000;
    expect(a.bySession(two.token)).toBeUndefined();
  });

  it("keeps no code or session token in the file as it was given out", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-accounts-"));
    const a = new Accounts(join(dir, "people.db"), RULES);
    const code = a.newCode("ada@example.com");
    const s = a.signIn("ada@example.com", code);
    a.close();
    expect(statSync(join(dir, "people.db")).mode & 0o077).toBe(0);
    const raw = ["people.db", "people.db-wal"].map((f) => { try { return readFileSync(join(dir, f), "latin1"); } catch { return ""; } }).join("");
    expect(raw).toContain("ada@example.com");
    expect(raw).not.toContain(s?.token ?? "none");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("what a person can spend", () => {
  it("starts each day with the free allowance and no balance", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    expect(a.allowance(ada.id)).toEqual({ freeKobo: 1000, balanceKobo: 0 });
  });

  it("spends the free allowance first, then what was paid for, and renews the free part next day", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    expect(a.topUp(ada.id, 5000, "pay-1", "Top-up")).toBe(true);
    expect(a.charge(ada.id, 400, 1, "a job")).toEqual({ freeKobo: 400, paidKobo: 0 });
    expect(a.charge(ada.id, 900, 2, "a job")).toEqual({ freeKobo: 600, paidKobo: 300 });
    expect(a.allowance(ada.id)).toEqual({ freeKobo: 0, balanceKobo: 4700 });
    clock.now += 86_400_000;
    expect(a.allowance(ada.id)).toEqual({ freeKobo: 1000, balanceKobo: 4700 });
  });

  it("charges for the same work once", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    a.charge(ada.id, 300, 4, "a job");
    expect(a.charge(ada.id, 300, 4, "a job")).toEqual({ freeKobo: 0, paidKobo: 0 });
    expect(a.chargedLines(ada.id)).toBe(4);
    expect(a.allowance(ada.id).freeKobo).toBe(700);
  });

  it("never takes a balance below zero", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    a.topUp(ada.id, 100, "pay-1", "Top-up");
    expect(a.charge(ada.id, 5000, 1, "a job")).toEqual({ freeKobo: 1000, paidKobo: 100 });
    expect(a.allowance(ada.id)).toEqual({ freeKobo: 0, balanceKobo: 0 });
  });

  it("adds a payment once however often it is reported", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    expect(a.topUp(ada.id, 150_000, "pay-9", "Top-up")).toBe(true);
    expect(a.topUp(ada.id, 150_000, "pay-9", "Top-up")).toBe(false);
    expect(a.allowance(ada.id).balanceKobo).toBe(150_000);
    expect(a.entries(ada.id)).toMatchObject([{ kobo: 150_000, kind: "topup" }]);
    expect(() => a.topUp(ada.id, 10.5, "pay-10", "x")).toThrow(/whole number/);
    expect(() => a.topUp(ada.id, -5, "pay-11", "x")).toThrow(/more than zero/);
  });

  it("stops giving free use once everyone together has used the day's total, without touching what people paid for", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    const eve = person(a, clock, "eve@example.com");
    const joe = person(a, clock, "joe@example.com");
    a.charge(ada.id, 1000, 1, "a job");
    a.charge(eve.id, 1000, 1, "a job");
    // 2500 for everyone, 2000 used: the third person gets what is left, not a full share.
    expect(a.allowance(joe.id).freeKobo).toBe(500);
    a.topUp(joe.id, 2000, "pay-1", "Top-up");
    expect(a.charge(joe.id, 900, 1, "a job")).toEqual({ freeKobo: 500, paidKobo: 400 });
    expect(a.allowance(joe.id)).toEqual({ freeKobo: 0, balanceKobo: 1600 });
  });

  it("keeps one person's money apart from another's", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    const eve = person(a, clock, "eve@example.com");
    a.topUp(ada.id, 5000, "pay-1", "Top-up");
    a.charge(eve.id, 3000, 1, "a job");
    expect(a.allowance(ada.id)).toEqual({ freeKobo: 1000, balanceKobo: 5000 });
    expect(a.entries(eve.id)).toEqual([]);
  });
});
