import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { UNITS_PER_PAYABLE, type Charged } from "./places.js";

/**
 * Who may use a ladder that is run for other people, and what each has left to spend.
 *
 * Signing in is an email address and a code sent to it: there is no password
 * to choose, forget or leak. Codes and session tokens are stored only as
 * hashes, so a copy of the file signs nobody in. Money is whole kobo, and
 * every change to a balance is a line in `entries` that says why; the balance
 * is never edited on its own.
 */

/**
 * Amounts called "kobo" here are whole units of the ACCOUNT'S currency: kobo for an account charged in
 * naira, hundredths of a cent for one charged in dollars (see places.ts). The name is from when there was one currency.
 */
export interface Account {
  id: string;
  email: string;
  balanceKobo: number;
  createdAt: number;
  /** What this person is charged in. Naira until they say they are somewhere else. */
  currency: Charged;
  /** The country they said they are in, once they have. */
  country?: string;
}

export interface Allowance {
  /** Left of today's free allowance. */
  freeKobo: number;
  /** Paid for, and kept until spent. */
  balanceKobo: number;
}

/** A request for unused money back. `outcome` is set once the operator has dealt with it. */
export interface Refund { id: number; accountId: string; email: string; currency: Charged; kobo: number; sentKobo: number; askedAt: number; outcome?: "refunded" | "declined"; note?: string }

export interface AccountRules {
  /** What each person may spend a day without paying. */
  freeDailyKobo: number;
  /** What everyone's free use together may cost in a day. Past it, only paid balances are spent. */
  freeDailyTotalKobo: number;
  /**
   * Set where people outside Nigeria are charged in dollars: what each may use a day without paying, in
   * dollar units, and how many kobo one dollar unit is worth, so the day's total can be counted across both.
   */
  usd?: { freeDailyUnits: number; koboPerUnit: number };
}

const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const SECONDS_BETWEEN_CODES = 60;
const CODES_PER_DAY = 8;
const SESSION_DAYS = 30;
const PAYMENTS_PER_HOUR = 10;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The address as it is stored, or undefined if it cannot be one. Deliberately loose: the code arriving is the real test. */
export function cleanEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>"',;:\\]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email) ? email : undefined;
}

export class TooSoon extends Error {}

interface AccountRow { id: string; email: string; balance_kobo: number; created_at: number; currency: string; country: string | null }
const toAccount = (r: AccountRow): Account => ({ id: r.id, email: r.email, balanceKobo: r.balance_kobo, createdAt: r.created_at, currency: r.currency === "USD" ? "USD" : "NGN", ...(r.country !== null ? { country: r.country } : {}) });

export class Accounts {
  private readonly db: DatabaseSync;

  constructor(file: string, private readonly rules: AccountRules, private readonly now: () => number = Date.now) {
    if (file !== ":memory:") {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      // Everyone's address and balance: readable by ladder's own user and nobody else. The database's side files copy this.
      closeSync(openSync(file, "a", 0o600));
      chmodSync(file, 0o600);
    }
    // Loaded here and not at the top: Node prints a warning when its database is first loaded, and only a
    // ladder run for other people should ever see it.
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    this.db = new sqlite.DatabaseSync(file);
    // Two server processes must never both think they hold the same kobo.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, balance_kobo INTEGER NOT NULL DEFAULT 0 CHECK (balance_kobo >= 0), charged_lines INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL, sent_at INTEGER NOT NULL, day TEXT NOT NULL, sent_today INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id), at INTEGER NOT NULL, kobo INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT UNIQUE, note TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS payments (ref TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), kobo INTEGER NOT NULL, started_at INTEGER NOT NULL, paid_at INTEGER);
      CREATE TABLE IF NOT EXISTS left_free (email_hash TEXT PRIMARY KEY, day TEXT NOT NULL, kobo INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS free_use (account_id TEXT NOT NULL REFERENCES accounts(id), day TEXT NOT NULL, kobo INTEGER NOT NULL, PRIMARY KEY (account_id, day));
    `);
    // Added after the first version: a file made before it gains the column here.
    this.db.exec("CREATE TABLE IF NOT EXISTS refunds (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id), kobo INTEGER NOT NULL CHECK (kobo > 0), sent_kobo INTEGER NOT NULL DEFAULT 0, asked_at INTEGER NOT NULL, settled_at INTEGER, outcome TEXT, note TEXT NOT NULL DEFAULT '')");
    if (!(this.db.prepare("PRAGMA table_info(payments)").all() as { name: string }[]).some((c) => c.name === "refunded_kobo")) this.db.exec("ALTER TABLE payments ADD COLUMN refunded_kobo INTEGER NOT NULL DEFAULT 0");
    // Which company took each payment, and its own name for it. Every payment made before there was a choice went through Paystack.
    if (!(this.db.prepare("PRAGMA table_info(payments)").all() as { name: string }[]).some((c) => c.name === "rail")) this.db.exec("ALTER TABLE payments ADD COLUMN rail TEXT NOT NULL DEFAULT 'paystack'; ALTER TABLE payments ADD COLUMN provider_ref TEXT");
    const columns = (this.db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).map((c) => c.name);
    if (!columns.includes("deleted_at")) this.db.exec("ALTER TABLE accounts ADD COLUMN deleted_at INTEGER");
    if (!columns.includes("currency")) this.db.exec("ALTER TABLE accounts ADD COLUMN currency TEXT NOT NULL DEFAULT 'NGN'; ALTER TABLE accounts ADD COLUMN country TEXT;");
  }

  close(): void { this.db.close(); }

  private atomically<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Makes a sign-in code for this address and returns it, to be sent to the address and nowhere else.
   * Throws TooSoon when the address has been sent codes too often, so nobody's inbox can be flooded through us.
   */
  newCode(email: string): string {
    const now = this.now();
    return this.atomically(() => {
      const had = this.db.prepare("SELECT sent_at, day, sent_today FROM codes WHERE email = ?").get(email) as { sent_at: number; day: string; sent_today: number } | undefined;
      const today = had !== undefined && had.day === day(now) ? had.sent_today : 0;
      if (had !== undefined && now - had.sent_at < SECONDS_BETWEEN_CODES * 1000) throw new TooSoon("A code was sent a moment ago. Check your email, or wait a minute and ask again.");
      if (today >= CODES_PER_DAY) throw new TooSoon("Too many codes have been sent to this address today. Try again tomorrow.");
      // An address that asked for a code and never used it is not an account, and is not kept past the day.
      this.db.prepare("DELETE FROM codes WHERE day < ? AND email <> ?").run(day(now), email);
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      this.db.prepare("INSERT OR REPLACE INTO codes (email, code_hash, expires_at, tries, sent_at, day, sent_today) VALUES (?, ?, ?, 0, ?, ?, ?)")
        .run(email, hash(`${email}:${code}`), now + CODE_MINUTES * 60_000, now, day(now), today + 1);
      return code;
    });
  }

  /**
   * Checks a code. Right: the code is used up, the account exists from now on, and a session token is returned.
   * Wrong: undefined, and after a few misses the code stops working, so six digits cannot be guessed through.
   */
  signIn(email: string, code: string): { token: string; account: Account } | undefined {
    const now = this.now();
    return this.atomically(() => {
      const row = this.db.prepare("SELECT code_hash, expires_at, tries FROM codes WHERE email = ?").get(email) as { code_hash: string; expires_at: number; tries: number } | undefined;
      if (row === undefined || row.expires_at <= now || row.tries >= CODE_TRIES) return undefined;
      if (!same(row.code_hash, hash(`${email}:${code.trim()}`))) {
        this.db.prepare("UPDATE codes SET tries = tries + 1 WHERE email = ?").run(email);
        return undefined;
      }
      // Kept, spent, so the limits on how often codes are sent still count it.
      this.db.prepare("UPDATE codes SET expires_at = 0 WHERE email = ?").run(email);
      let account = this.byEmail(email);
      if (account === undefined) {
        // The id names the person's folder, so it is ours to choose and never anything they typed.
        const id = randomBytes(12).toString("hex");
        this.db.prepare("INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?)").run(id, email, now);
        account = { id, email, balanceKobo: 0, createdAt: now, currency: "NGN" };
        // Someone who deleted their account today and came straight back has already had today's free use.
        const had = this.db.prepare("SELECT day, kobo FROM left_free WHERE email_hash = ?").get(hash(email)) as { day: string; kobo: number } | undefined;
        if (had !== undefined && had.day === day(now) && had.kobo > 0) this.db.prepare("INSERT INTO free_use (account_id, day, kobo) VALUES (?, ?, ?)").run(id, had.day, had.kobo);
        this.db.prepare("DELETE FROM left_free WHERE email_hash = ?").run(hash(email));
      }
      const token = randomBytes(32).toString("base64url");
      this.db.prepare("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)").run(hash(token), account.id, now + SESSION_DAYS * 86_400_000);
      this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
      return { token, account };
    });
  }

  private byEmail(email: string): Account | undefined {
    const r = this.db.prepare("SELECT id, email, balance_kobo, created_at, currency, country FROM accounts WHERE email = ?").get(email) as AccountRow | undefined;
    return r && toAccount(r);
  }

  /** The account a session token belongs to, if the token is still good. */
  /** The address an account signs in with, for the operator to write to. Undefined once the account is deleted. */
  emailOf(accountId: string): string | undefined {
    return (this.db.prepare("SELECT email FROM accounts WHERE id = ? AND deleted_at IS NULL").get(accountId) as { email: string } | undefined)?.email;
  }

  bySession(token: string): Account | undefined {
    const r = this.db.prepare("SELECT a.id, a.email, a.balance_kobo, a.created_at, a.currency, a.country FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?")
      .get(hash(token), this.now()) as AccountRow | undefined;
    return r && toAccount(r);
  }

  signOut(token: string): void { this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash(token)); }

  /** What an account is charged in. */
  currencyOf(accountId: string): Charged {
    return (this.db.prepare("SELECT currency FROM accounts WHERE id = ?").get(accountId) as { currency: string } | undefined)?.currency === "USD" ? "USD" : "NGN";
  }

  /**
   * Records where a person says they are, which decides what they are charged in. Refused (false) while
   * they hold money or wait for a refund in the other currency: a balance is never converted, because
   * the rate between the two is ours to set and theirs to dispute.
   */
  setPlace(accountId: string, country: string, currency: Charged): boolean {
    if (currency === "USD" && this.rules.usd === undefined) return false;
    return this.atomically(() => {
      const acct = this.db.prepare("SELECT currency, balance_kobo FROM accounts WHERE id = ? AND deleted_at IS NULL").get(accountId) as { currency: string; balance_kobo: number } | undefined;
      if (acct === undefined) return false;
      if (acct.currency !== currency) {
        if (acct.balance_kobo > 0 || this.refundAsked(accountId) !== undefined) return false;
        // Today's free use moves with them, at the rate the day's total is counted by, so changing country is not a second allowance.
        const rate = this.rules.usd?.koboPerUnit ?? 1;
        this.db.prepare(`UPDATE free_use SET kobo = CAST(${currency === "USD" ? "kobo / ?" : "kobo * ?"} AS INTEGER) WHERE account_id = ? AND day = ?`).run(rate, accountId, day(this.now()));
      }
      this.db.prepare("UPDATE accounts SET currency = ?, country = ? WHERE id = ?").run(currency, country, accountId);
      return true;
    });
  }

  /** What the person can spend now. The free part shrinks to nothing once everyone's free use has reached the day's total. */
  allowance(accountId: string): Allowance {
    const today = day(this.now());
    const usd = this.rules.usd;
    const mine = this.currencyOf(accountId) === "USD" && usd !== undefined ? { daily: usd.freeDailyUnits, kobo: usd.koboPerUnit } : { daily: this.rules.freeDailyKobo, kobo: 1 };
    const used = (this.db.prepare("SELECT kobo FROM free_use WHERE account_id = ? AND day = ?").get(accountId, today) as { kobo: number } | undefined)?.kobo ?? 0;
    // Counted in kobo whatever each person is charged in: it is one limit on what the service gives away in a day.
    const everyone = (this.db.prepare("SELECT COALESCE(SUM(CASE WHEN a.currency = 'USD' THEN f.kobo * ? ELSE f.kobo END), 0) AS kobo FROM free_use f JOIN accounts a ON a.id = f.account_id WHERE f.day = ?").get(usd?.koboPerUnit ?? 1, today) as { kobo: number }).kobo;
    const balance = (this.db.prepare("SELECT balance_kobo FROM accounts WHERE id = ?").get(accountId) as { balance_kobo: number } | undefined)?.balance_kobo ?? 0;
    return { freeKobo: Math.max(0, Math.floor(Math.min(mine.daily - used, (this.rules.freeDailyTotalKobo - everyone) / mine.kobo))), balanceKobo: balance };
  }

  /**
   * Takes what a job cost: from today's free allowance first, then from the paid balance.
   * `lines` is how far through the person's spending record this charge reaches; a charge that
   * does not reach further than the last one is a repeat and takes nothing.
   * A job can end slightly over what was left (its budget is set before it starts); the balance stops at zero.
   */
  charge(accountId: string, kobo: number, lines: number, note: string): { freeKobo: number; paidKobo: number } {
    const amount = Math.max(0, Math.ceil(kobo));
    return this.atomically(() => {
      const acct = this.db.prepare("SELECT charged_lines, balance_kobo FROM accounts WHERE id = ?").get(accountId) as { charged_lines: number; balance_kobo: number } | undefined;
      if (acct === undefined || lines <= acct.charged_lines) return { freeKobo: 0, paidKobo: 0 };
      this.db.prepare("UPDATE accounts SET charged_lines = ? WHERE id = ?").run(lines, accountId);
      const fromFree = Math.min(amount, this.allowance(accountId).freeKobo);
      const fromPaid = Math.min(amount - fromFree, acct.balance_kobo);
      const now = this.now();
      if (fromFree > 0) this.db.prepare("INSERT INTO free_use (account_id, day, kobo) VALUES (?, ?, ?) ON CONFLICT (account_id, day) DO UPDATE SET kobo = kobo + excluded.kobo").run(accountId, day(now), fromFree);
      if (fromPaid > 0) {
        this.db.prepare("UPDATE accounts SET balance_kobo = balance_kobo - ? WHERE id = ?").run(fromPaid, accountId);
        this.db.prepare("INSERT INTO entries (account_id, at, kobo, kind, note) VALUES (?, ?, ?, 'job', ?)").run(accountId, now, -fromPaid, note.slice(0, 200));
      }
      return { freeKobo: fromFree, paidKobo: fromPaid };
    });
  }

  /** How far through the person's spending record they have been charged. */
  chargedLines(accountId: string): number {
    return (this.db.prepare("SELECT charged_lines FROM accounts WHERE id = ?").get(accountId) as { charged_lines: number } | undefined)?.charged_lines ?? 0;
  }

  /**
   * Adds money someone paid. `ref` is the payment's own reference: the same payment reported twice
   * (a retried notice, a refreshed page) is added once. Returns false for a repeat.
   */
  topUp(accountId: string, kobo: number, ref: string, note: string): boolean {
    if (!Number.isInteger(kobo) || kobo <= 0) throw new Error("a top-up must be a whole number of kobo, more than zero");
    return this.atomically(() => {
      if (this.db.prepare("SELECT 1 FROM entries WHERE ref = ?").get(ref) !== undefined) return false;
      this.db.prepare("INSERT INTO entries (account_id, at, kobo, kind, ref, note) VALUES (?, ?, ?, 'topup', ?, ?)").run(accountId, this.now(), kobo, ref, note.slice(0, 200));
      this.db.prepare("UPDATE accounts SET balance_kobo = balance_kobo + ? WHERE id = ?").run(kobo, accountId);
      return true;
    });
  }

  /**
   * Notes that a person has set out to pay this much, and returns the reference the payment will carry.
   * Throws TooSoon for someone starting payments over and over.
   */
  startPayment(accountId: string, kobo: number, rail = "paystack"): string {
    if (!Number.isInteger(kobo) || kobo <= 0) throw new Error("a payment must be a whole number of kobo, more than zero");
    const now = this.now();
    const recent = (this.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE account_id = ? AND started_at > ?").get(accountId, now - 3_600_000) as { n: number }).n;
    if (recent >= PAYMENTS_PER_HOUR) throw new TooSoon("Too many payments have been started. Try again in an hour.");
    const ref = `ladder-${randomBytes(12).toString("hex")}`;
    this.db.prepare("INSERT INTO payments (ref, account_id, kobo, started_at, rail) VALUES (?, ?, ?, ?, ?)").run(ref, accountId, kobo, now, rail);
    return ref;
  }

  /** Keeps the payment company's own name for a payment, which it is asked for by later. */
  setProviderRef(ref: string, providerRef: string): void {
    this.db.prepare("UPDATE payments SET provider_ref = ? WHERE ref = ? AND paid_at IS NULL").run(providerRef.slice(0, 200), ref);
  }

  /** A payment this server started: whose it is, how much it was for, and whether it has been added yet. */
  payment(ref: string): { accountId: string; kobo: number; added: boolean; currency: Charged; rail: string; providerRef?: string } | undefined {
    const r = this.db.prepare("SELECT p.account_id, p.kobo, p.paid_at, p.rail, p.provider_ref, a.currency FROM payments p JOIN accounts a ON a.id = p.account_id WHERE p.ref = ?").get(ref) as { account_id: string; kobo: number; paid_at: number | null; rail: string; provider_ref: string | null; currency: string } | undefined;
    return r && { accountId: r.account_id, kobo: r.kobo, added: r.paid_at !== null, currency: r.currency === "USD" ? "USD" : "NGN", rail: r.rail, ...(r.provider_ref !== null ? { providerRef: r.provider_ref } : {}) };
  }

  /**
   * Adds a payment to its owner's balance, once. Called only when the payment processor has confirmed it:
   * `paidKobo` and `currency` are what it says was paid, in the smallest amount that currency is paid in
   * (kobo, cents). Anything but the full amount, in the currency the account is charged in, adds nothing.
   * So does word from any company but the one the payment was started with: each vouches only for its own.
   * Returns the kobo added now (0 for a repeat, an unknown reference or the wrong amount).
   */
  confirmPayment(ref: string, paidKobo: number, currency: string, rail = "paystack"): number {
    const known = this.payment(ref);
    if (known === undefined || rail !== known.rail || currency !== known.currency || paidKobo * UNITS_PER_PAYABLE[known.currency] !== known.kobo) return 0;
    if (!this.topUp(known.accountId, known.kobo, ref, "Top-up")) return 0;
    this.db.prepare("UPDATE payments SET paid_at = ? WHERE ref = ?").run(this.now(), ref);
    return known.kobo;
  }

  /**
   * Deletes an account: the address, every session and code, and the record of free use all go.
   * What stays is the list of payments and paid spending, under a name that is no longer anyone's,
   * because accounts for money must be kept. Whatever was left of a paid balance is given up, and
   * the record says so. The same address can sign up afresh afterwards.
   * Returns false if there was no such account.
   */
  remove(accountId: string): boolean {
    const now = this.now();
    return this.atomically(() => {
      const acct = this.db.prepare("SELECT email, balance_kobo FROM accounts WHERE id = ? AND deleted_at IS NULL").get(accountId) as { email: string; balance_kobo: number } | undefined;
      if (acct === undefined) return false;
      const used = (this.db.prepare("SELECT kobo FROM free_use WHERE account_id = ? AND day = ?").get(accountId, day(now)) as { kobo: number } | undefined)?.kobo ?? 0;
      // Only a hash of the address, and only until tomorrow matters: enough to stop deleting and rejoining for a fresh allowance.
      if (used > 0) this.db.prepare("INSERT OR REPLACE INTO left_free (email_hash, day, kobo) VALUES (?, ?, ?)").run(hash(acct.email), day(now), used);
      this.db.prepare("DELETE FROM left_free WHERE day < ?").run(day(now));
      this.db.prepare("DELETE FROM sessions WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM codes WHERE email = ?").run(acct.email);
      this.db.prepare("DELETE FROM free_use WHERE account_id = ?").run(accountId);
      if (acct.balance_kobo > 0) this.db.prepare("INSERT INTO entries (account_id, at, kobo, kind, note) VALUES (?, ?, ?, 'closed', 'Balance given up when the account was deleted')").run(accountId, now, -acct.balance_kobo);
      this.db.prepare("UPDATE accounts SET email = ?, balance_kobo = 0, deleted_at = ? WHERE id = ?").run(`deleted:${accountId}`, now, accountId);
      return true;
    });
  }

  /**
   * A person asks for what they paid and have not used. The whole balance is set aside at once, so it
   * cannot be spent while the operator decides. One request at a time. Undefined if there is nothing to ask for.
   */
  askRefund(accountId: string): Refund | undefined {
    const now = this.now();
    return this.atomically(() => {
      const acct = this.db.prepare("SELECT balance_kobo FROM accounts WHERE id = ? AND deleted_at IS NULL").get(accountId) as { balance_kobo: number } | undefined;
      if (acct === undefined || acct.balance_kobo <= 0 || this.refundAsked(accountId) !== undefined) return undefined;
      this.db.prepare("UPDATE accounts SET balance_kobo = 0 WHERE id = ?").run(accountId);
      this.db.prepare("INSERT INTO entries (account_id, at, kobo, kind, note) VALUES (?, ?, ?, 'refund_asked', 'Set aside while a refund is decided')").run(accountId, now, -acct.balance_kobo);
      this.db.prepare("INSERT INTO refunds (account_id, kobo, asked_at) VALUES (?, ?, ?)").run(accountId, acct.balance_kobo, now);
      return this.refundAsked(accountId);
    });
  }

  /** The person's request that is still waiting, if they have one. */
  refundAsked(accountId: string): Refund | undefined {
    return this.refunds().find((r) => r.accountId === accountId);
  }

  /** Requests for money back, oldest first: those waiting, or all of them. */
  refunds(all = false): Refund[] {
    const rows = this.db.prepare(`SELECT r.id, r.account_id, r.kobo, r.sent_kobo, r.asked_at, r.settled_at, r.outcome, r.note, a.email, a.currency FROM refunds r JOIN accounts a ON a.id = r.account_id ${all ? "" : "WHERE r.settled_at IS NULL"} ORDER BY r.id`).all() as unknown as { id: number; account_id: string; kobo: number; sent_kobo: number; asked_at: number; settled_at: number | null; outcome: string | null; note: string; email: string; currency: string }[];
    return rows.map((r) => ({ id: r.id, accountId: r.account_id, email: r.email, currency: r.currency === "USD" ? "USD" as const : "NGN" as const, kobo: r.kobo, sentKobo: r.sent_kobo, askedAt: r.asked_at, ...(r.settled_at !== null ? { outcome: r.outcome === "declined" ? "declined" as const : "refunded" as const, note: r.note } : {}) }));
  }

  /**
   * Which of the person's payments to send `kobo` back against, newest first. A payment processor
   * returns money only to the payment it came from, and never more than that payment was.
   * The parts can add up to less than was asked: money added by hand has no payment to go back to.
   */
  refundParts(id: number, kobo: number, step = 1): { ref: string; kobo: number; rail: string; providerRef?: string }[] {
    const refund = this.refunds().find((r) => r.id === id);
    if (refund === undefined) return [];
    const paid = this.db.prepare("SELECT ref, kobo - refunded_kobo AS open, rail, provider_ref FROM payments WHERE account_id = ? AND paid_at IS NOT NULL AND kobo > refunded_kobo ORDER BY paid_at DESC").all(refund.accountId) as { ref: string; open: number; rail: string; provider_ref: string | null }[];
    const parts: { ref: string; kobo: number; rail: string; providerRef?: string }[] = [];
    let left = Math.min(kobo, refund.kobo - refund.sentKobo);
    for (const p of paid) {
      if (left <= 0) break;
      // Only whole payable amounts can be sent (`step` units each): a fraction of a cent stays behind and returns to the balance.
      const part = Math.floor(Math.min(left, p.open) / step) * step;
      if (part <= 0) continue;
      parts.push({ ref: p.ref, kobo: part, rail: p.rail, ...(p.provider_ref !== null ? { providerRef: p.provider_ref } : {}) });
      left -= part;
    }
    return parts;
  }

  /** Notes that this much was sent back against one payment. Written straight after each one, so a run cut short is picked up where it stopped. */
  refundSent(id: number, ref: string, kobo: number): void {
    this.atomically(() => {
      this.db.prepare("UPDATE payments SET refunded_kobo = refunded_kobo + ? WHERE ref = ?").run(kobo, ref);
      this.db.prepare("UPDATE refunds SET sent_kobo = sent_kobo + ? WHERE id = ? AND settled_at IS NULL").run(kobo, id);
    });
  }

  /**
   * Closes a request. Whatever was set aside and neither sent back nor kept (`keptKobo`: a processor's
   * fee, say) returns to the person's balance, so no kobo is ever left unaccounted for.
   * Declining is closing with nothing kept. Returns what went back to the balance, or undefined if the request is not open.
   */
  closeRefund(id: number, keptKobo: number, note: string): number | undefined {
    const now = this.now();
    return this.atomically(() => {
      const r = this.db.prepare("SELECT account_id, kobo, sent_kobo FROM refunds WHERE id = ? AND settled_at IS NULL").get(id) as { account_id: string; kobo: number; sent_kobo: number } | undefined;
      if (r === undefined) return undefined;
      const kept = Math.max(0, Math.min(Math.floor(keptKobo), r.kobo - r.sent_kobo));
      const back = r.kobo - r.sent_kobo - kept;
      const gone = (this.db.prepare("SELECT deleted_at FROM accounts WHERE id = ?").get(r.account_id) as { deleted_at: number | null } | undefined)?.deleted_at ?? null;
      if (r.sent_kobo > 0) this.db.prepare("INSERT INTO entries (account_id, at, kobo, kind, note) VALUES (?, ?, 0, 'refunded', ?)").run(r.account_id, now, `${r.sent_kobo} kobo sent back${kept > 0 ? `, ${kept} kobo kept for the payment processor's fee` : ""}`);
      // An account deleted while it waited has no balance to return to: what is left is given up, as on any deletion.
      if (back > 0 && gone === null) {
        this.db.prepare("UPDATE accounts SET balance_kobo = balance_kobo + ? WHERE id = ?").run(back, r.account_id);
        this.db.prepare("INSERT INTO entries (account_id, at, kobo, kind, note) VALUES (?, ?, ?, 'refund_returned', ?)").run(r.account_id, now, back, r.sent_kobo > 0 ? "Not sent back; returned to the balance" : "Refund declined; returned to the balance");
      }
      this.db.prepare("UPDATE refunds SET settled_at = ?, outcome = ?, note = ? WHERE id = ?").run(now, r.sent_kobo > 0 ? "refunded" : "declined", note.slice(0, 300), id);
      return gone === null ? back : 0;
    });
  }

  /** The last request that was closed, so the person can be told what became of it. */
  lastRefund(accountId: string): Refund | undefined {
    return this.refunds(true).filter((r) => r.accountId === accountId && r.outcome !== undefined).pop();
  }

  /** The person's payments and paid spending, newest first. */
  entries(accountId: string, limit = 50): { at: number; kobo: number; kind: string; note: string }[] {
    return this.db.prepare("SELECT at, kobo, kind, note FROM entries WHERE account_id = ? ORDER BY id DESC LIMIT ?").all(accountId, limit) as { at: number; kobo: number; kind: string; note: string }[];
  }
}
