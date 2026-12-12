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

describe("asking for unused money back", () => {
  const paid = (a: Accounts, id: string, kobo: number): string => { const ref = a.startPayment(id, kobo); expect(a.confirmPayment(ref, kobo, "NGN")).toBe(kobo); return ref; };

  it("sets the whole balance aside at once, one request at a time", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    expect(a.askRefund(ada.id)).toBeUndefined();
    paid(a, ada.id, 50_000);
    const asked = a.askRefund(ada.id);
    expect(asked).toMatchObject({ accountId: ada.id, email: "ada@example.com", kobo: 50_000, sentKobo: 0 });
    expect(a.allowance(ada.id).balanceKobo).toBe(0);
    expect(a.askRefund(ada.id)).toBeUndefined();
    // Money added while it waits is a new balance, not part of the request.
    paid(a, ada.id, 20_000);
    expect(a.refundAsked(ada.id)?.kobo).toBe(50_000);
    expect(a.allowance(ada.id).balanceKobo).toBe(20_000);
  });

  it("is sent back against the payments it came from, newest first, and never more than each was", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    const first = paid(a, ada.id, 50_000);
    clock.now += 1000;
    const second = paid(a, ada.id, 150_000);
    a.charge(ada.id, 1000 + 30_000, 1, "work"); // The free allowance, then 30,000 of what was paid.
    const id = a.askRefund(ada.id)?.id ?? 0;
    expect(a.refundParts(id, 170_000)).toEqual([{ ref: second, kobo: 150_000, rail: "paystack" }, { ref: first, kobo: 20_000, rail: "paystack" }]);
    a.refundSent(id, second, 150_000);
    // Cut short after the first part: what is left is only the rest.
    expect(a.refundParts(id, 170_000)).toEqual([{ ref: first, kobo: 20_000, rail: "paystack" }]);
    a.refundSent(id, first, 20_000);
    expect(a.closeRefund(id, 0, "")).toBe(0);
    expect(a.lastRefund(ada.id)).toMatchObject({ outcome: "refunded", sentKobo: 170_000 });
    expect(a.refundAsked(ada.id)).toBeUndefined();
    expect(a.closeRefund(id, 0, "")).toBeUndefined();
    // A payment already sent back cannot be sent back again.
    paid(a, ada.id, 50_000);
    const again = a.askRefund(ada.id)?.id ?? 0;
    expect(a.refundParts(again, 50_000).map((p) => p.kobo)).toEqual([50_000]);
    expect(a.refundParts(again, 50_000)[0]?.ref).not.toBe(second);
  });

  it("returns to the balance whatever is neither sent nor kept, and all of it when declined", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    const ref = paid(a, ada.id, 50_000);
    a.topUp(ada.id, 10_000, "gift-1", "Added by hand"); // No payment to send this part back to.
    const id = a.askRefund(ada.id)?.id ?? 0;
    expect(a.refundParts(id, 60_000 - 750)).toEqual([{ ref, kobo: 50_000, rail: "paystack" }]);
    a.refundSent(id, ref, 50_000);
    expect(a.closeRefund(id, 750, "")).toBe(9250);
    expect(a.allowance(ada.id).balanceKobo).toBe(9250);

    const ben = person(a, clock, "ben@example.com");
    paid(a, ben.id, 50_000);
    const no = a.askRefund(ben.id)?.id ?? 0;
    expect(a.closeRefund(no, 0, "Used after asking")).toBe(50_000);
    expect(a.allowance(ben.id).balanceKobo).toBe(50_000);
    expect(a.lastRefund(ben.id)).toMatchObject({ outcome: "declined", note: "Used after asking" });
    // Every kobo is accounted for: what came in equals what is held, was spent, sent back or kept.
    expect(a.entries(ben.id).reduce((sum, e) => sum + e.kobo, 0)).toBe(50_000);
  });

  it("can still be paid after the account is deleted, with nothing returned to a balance nobody has", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    const ref = paid(a, ada.id, 50_000);
    const id = a.askRefund(ada.id)?.id ?? 0;
    a.remove(ada.id);
    expect(a.refunds()).toMatchObject([{ id, kobo: 50_000 }]);
    a.refundSent(id, ref, 40_000);
    expect(a.closeRefund(id, 0, "")).toBe(0);
  });
});

describe("people charged in dollars", () => {
  // ₦1,600 to the dollar: a dollar unit (a hundredth of a cent) is 16 kobo. ₦10 a day free is 62 units.
  const BOTH = { freeDailyKobo: 1000, freeDailyTotalKobo: 2500, usd: { freeDailyUnits: 62, koboPerUnit: 16 } };

  it("start in naira, and move to dollars when they say they are elsewhere", () => {
    const { a, clock } = fresh(BOTH);
    const ada = person(a, clock, "ada@example.com");
    expect(a.bySession(ada.token)).toMatchObject({ currency: "NGN" });
    expect(a.bySession(ada.token)?.country).toBeUndefined();
    expect(a.setPlace(ada.id, "KE", "USD")).toBe(true);
    expect(a.bySession(ada.token)).toMatchObject({ currency: "USD", country: "KE" });
    expect(a.allowance(ada.id)).toEqual({ freeKobo: 62, balanceKobo: 0 });
  });

  it("cannot be turned on for a service that only takes naira", () => {
    const { a, clock } = fresh();
    const ada = person(a, clock, "ada@example.com");
    expect(a.setPlace(ada.id, "KE", "USD")).toBe(false);
    expect(a.setPlace(ada.id, "NG", "NGN")).toBe(true);
  });

  it("share one daily limit on free use with everyone else, counted in kobo", () => {
    const { a, clock } = fresh(BOTH);
    const ada = person(a, clock, "ada@example.com");
    const ken = person(a, clock, "ken@example.com");
    a.setPlace(ken.id, "KE", "USD");
    a.charge(ada.id, 1000, 1, "work"); // 1,000 of the day's 2,500 kobo.
    a.charge(ken.id, 62, 1, "work"); // 62 units = 992 kobo.
    const eve = person(a, clock, "eve@example.com");
    a.setPlace(eve.id, "GH", "USD");
    // 508 kobo are left for everyone: 31 dollar units, or 508 kobo.
    expect(a.allowance(eve.id).freeKobo).toBe(31);
    const bola = person(a, clock, "bola@example.com");
    expect(a.allowance(bola.id).freeKobo).toBe(508);
  });

  it("do not get a second allowance by changing country, and cannot change while holding money", () => {
    const { a, clock } = fresh(BOTH);
    const ada = person(a, clock, "ada@example.com");
    a.charge(ada.id, 800, 1, "work");
    expect(a.setPlace(ada.id, "KE", "USD")).toBe(true);
    expect(a.allowance(ada.id).freeKobo).toBe(12); // 800 kobo used is 50 units of 62.
    const ref = a.startPayment(ada.id, 20_000);
    expect(a.confirmPayment(ref, 200, "USD")).toBe(20_000);
    expect(a.setPlace(ada.id, "NG", "NGN")).toBe(false);
    expect(a.setPlace(ada.id, "GH", "USD")).toBe(true);
    const id = a.askRefund(ada.id)?.id ?? 0;
    expect(a.setPlace(ada.id, "NG", "NGN")).toBe(false);
    a.closeRefund(id, 0, "no");
  });

  it("are credited only on the word of the company the payment was started with, and go back through it", () => {
    const { a, clock } = fresh(BOTH);
    const bia = person(a, clock, "bia@example.com");
    a.setPlace(bia.id, "BR", "USD");
    const ref = a.startPayment(bia.id, 50_000, "world");
    a.setProviderRef(ref, "w_123");
    expect(a.payment(ref)).toMatchObject({ rail: "world", providerRef: "w_123", added: false });
    expect(a.confirmPayment(ref, 500, "USD")).toBe(0);
    expect(a.confirmPayment(ref, 500, "USD", "paystack")).toBe(0);
    expect(a.confirmPayment(ref, 500, "USD", "world")).toBe(50_000);
    // Its name for the payment is fixed once the money is in.
    a.setProviderRef(ref, "w_other");
    const id = a.askRefund(bia.id)?.id ?? 0;
    expect(a.refundParts(id, 50_000, 100)).toEqual([{ ref, kobo: 50_000, rail: "world", providerRef: "w_123" }]);
  });

  it("treat payments recorded before there was a second company as Paystack's", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-accounts-"));
    const file = join(dir, "people.db");
    const old = new Accounts(file, RULES);
    const ada = old.signIn("ada@example.com", old.newCode("ada@example.com"))?.account.id ?? "";
    const ref = old.startPayment(ada, 50_000);
    old.close();
    // The file as an earlier version left it: no word of which company took a payment.
    const db = new DatabaseSync(file);
    db.exec("ALTER TABLE payments DROP COLUMN rail; ALTER TABLE payments DROP COLUMN provider_ref");
    db.close();
    const now = new Accounts(file, RULES);
    expect(now.payment(ref)).toMatchObject({ rail: "paystack", added: false });
    expect(now.confirmPayment(ref, 50_000, "NGN", "paystack")).toBe(50_000);
    now.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("are credited only for a payment in dollars, of the cents asked for", () => {
    const { a, clock } = fresh(BOTH);
    const ken = person(a, clock, "ken@example.com");
    a.setPlace(ken.id, "KE", "USD");
    const ref = a.startPayment(ken.id, 20_000); // $2
    expect(a.confirmPayment(ref, 200, "NGN")).toBe(0);
    expect(a.confirmPayment(ref, 20_000, "USD")).toBe(0);
    expect(a.confirmPayment(ref, 199, "USD")).toBe(0);
    expect(a.confirmPayment(ref, 200, "USD")).toBe(20_000);
    expect(a.allowance(ken.id).balanceKobo).toBe(20_000);
    // Sent back only in whole cents; the fraction of a cent stays with them.
    a.charge(ken.id, 62 + 1234, 1, "work");
    const id = a.askRefund(ken.id)?.id ?? 0;
    expect(a.refunds()[0]).toMatchObject({ currency: "USD", kobo: 18_766 });
    expect(a.refundParts(id, 18_766, 100)).toEqual([{ ref, kobo: 18_700, rail: "paystack" }]);
    a.refundSent(id, ref, 18_700);
    expect(a.closeRefund(id, 0, "")).toBe(66);
  });
});
