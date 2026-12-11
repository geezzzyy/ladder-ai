import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

/**
 * Who may use a ladder that is run for other people, and what each has left to spend.
 *
 * Signing in is an email address and a code sent to it: there is no password
 * to choose, forget or leak. Codes and session tokens are stored only as
 * hashes, so a copy of the file signs nobody in. Money is whole kobo, and
 * every change to a balance is a line in `entries` that says why; the balance
 * is never edited on its own.
 */

export interface Account { id: string; email: string; balanceKobo: number; createdAt: number }

export interface Allowance {
  /** Left of today's free allowance. */
  freeKobo: number;
  /** Paid for, and kept until spent. */
  balanceKobo: number;
}

export interface AccountRules {
  /** What each person may spend a day without paying. */
  freeDailyKobo: number;
  /** What everyone's free use together may cost in a day. Past it, only paid balances are spent. */
  freeDailyTotalKobo: number;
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
    if (!(this.db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).some((c) => c.name === "deleted_at")) this.db.exec("ALTER TABLE accounts ADD COLUMN deleted_at INTEGER");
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
        account = { id, email, balanceKobo: 0, createdAt: now };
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
    const r = this.db.prepare("SELECT id, email, balance_kobo, created_at FROM accounts WHERE email = ?").get(email) as { id: string; email: string; balance_kobo: number; created_at: number } | undefined;
    return r && { id: r.id, email: r.email, balanceKobo: r.balance_kobo, createdAt: r.created_at };
  }

  /** The account a session token belongs to, if the token is still good. */
  /** The address an account signs in with, for the operator to write to. Undefined once the account is deleted. */
  emailOf(accountId: string): string | undefined {
    return (this.db.prepare("SELECT email FROM accounts WHERE id = ? AND deleted_at IS NULL").get(accountId) as { email: string } | undefined)?.email;
  }

  bySession(token: string): Account | undefined {
    const r = this.db.prepare("SELECT a.id, a.email, a.balance_kobo, a.created_at FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?")
      .get(hash(token), this.now()) as { id: string; email: string; balance_kobo: number; created_at: number } | undefined;
    return r && { id: r.id, email: r.email, balanceKobo: r.balance_kobo, createdAt: r.created_at };
  }

  signOut(token: string): void { this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash(token)); }

  /** What the person can spend now. The free part shrinks to nothing once everyone's free use has reached the day's total. */
  allowance(accountId: string): Allowance {
    const today = day(this.now());
    const used = (this.db.prepare("SELECT kobo FROM free_use WHERE account_id = ? AND day = ?").get(accountId, today) as { kobo: number } | undefined)?.kobo ?? 0;
    const everyone = (this.db.prepare("SELECT COALESCE(SUM(kobo), 0) AS kobo FROM free_use WHERE day = ?").get(today) as { kobo: number }).kobo;
    const balance = (this.db.prepare("SELECT balance_kobo FROM accounts WHERE id = ?").get(accountId) as { balance_kobo: number } | undefined)?.balance_kobo ?? 0;
    return { freeKobo: Math.max(0, Math.min(this.rules.freeDailyKobo - used, this.rules.freeDailyTotalKobo - everyone)), balanceKobo: balance };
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
  startPayment(accountId: string, kobo: number): string {
    if (!Number.isInteger(kobo) || kobo <= 0) throw new Error("a payment must be a whole number of kobo, more than zero");
    const now = this.now();
    const recent = (this.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE account_id = ? AND started_at > ?").get(accountId, now - 3_600_000) as { n: number }).n;
    if (recent >= PAYMENTS_PER_HOUR) throw new TooSoon("Too many payments have been started. Try again in an hour.");
    const ref = `ladder-${randomBytes(12).toString("hex")}`;
    this.db.prepare("INSERT INTO payments (ref, account_id, kobo, started_at) VALUES (?, ?, ?, ?)").run(ref, accountId, kobo, now);
    return ref;
  }

  /** A payment this server started: whose it is, how much it was for, and whether it has been added yet. */
  payment(ref: string): { accountId: string; kobo: number; added: boolean } | undefined {
    const r = this.db.prepare("SELECT account_id, kobo, paid_at FROM payments WHERE ref = ?").get(ref) as { account_id: string; kobo: number; paid_at: number | null } | undefined;
    return r && { accountId: r.account_id, kobo: r.kobo, added: r.paid_at !== null };
  }

  /**
   * Adds a payment to its owner's balance, once. Called only when the payment processor has confirmed it:
   * `paidKobo` and `currency` are what it says was paid, and anything but the full amount in naira adds nothing.
   * Returns the kobo added now (0 for a repeat, an unknown reference or the wrong amount).
   */
  confirmPayment(ref: string, paidKobo: number, currency: string): number {
    const known = this.payment(ref);
    if (known === undefined || currency !== "NGN" || paidKobo !== known.kobo) return 0;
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

  /** The person's payments and paid spending, newest first. */
  entries(accountId: string, limit = 50): { at: number; kobo: number; kind: string; note: string }[] {
    return this.db.prepare("SELECT at, kobo, kind, note FROM entries WHERE account_id = ? ORDER BY id DESC LIMIT ?").all(accountId, limit) as { at: number; kobo: number; kind: string; note: string }[];
  }
}
