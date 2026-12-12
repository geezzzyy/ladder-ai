import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Accounts } from "./accounts.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetProject, listResults, pathsUnder, type SavedResult } from "./engine.js";
import { loadConfig } from "./config.js";
import { Sites } from "./sites.js";

/**
 * Renaming and removing projects, through the real command line: removing is
 * the one command that deletes a person's work, so what it will and will not
 * delete is checked against real folders.
 */
const HERE = join(__dirname, "..");
let root: string;
let home: string;
let made: string;

// These tests run the program as people do, from dist, which is built once before any test starts (vitest.setup.mjs).

function ladder(...args: string[]): Record<string, unknown> {
  const env = { ...process.env, LADDER_HOME: home, LADDER_PROJECTS_DIR: made, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  try {
    return JSON.parse(execFileSync(process.execPath, [join(HERE, "dist", "cli.js"), ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
  } catch (err) {
    const out = (err as { stdout?: string }).stdout ?? "";
    return JSON.parse(out.trim().split("\n").pop() || '{"type":"error","message":"no answer"}') as Record<string, unknown>;
  }
}
const registered = (): Record<string, { path: string; title?: string }> => JSON.parse(readFileSync(join(home, "projects.json"), "utf8")) as Record<string, { path: string; title?: string }>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-projects-")));
  home = join(root, "home");
  made = join(root, "made");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("a project's name", () => {
  it("is kept as it was written, and can be changed without moving anything", () => {
    expect(ladder("new", "--json", "Mama's Kitchen")).toMatchObject({ type: "created", name: "mama-s-kitchen" });
    expect(registered()["mama-s-kitchen"]?.title).toBe("Mama's Kitchen");
    const path = registered()["mama-s-kitchen"]?.path ?? "";
    expect(ladder("rename", "--json", "mama-s-kitchen", "Mama Put", "Kitchen")).toEqual({ type: "renamed", name: "mama-s-kitchen", title: "Mama Put Kitchen" });
    expect(registered()["mama-s-kitchen"]).toMatchObject({ title: "Mama Put Kitchen", path });
    expect(existsSync(join(path, "index.html"))).toBe(true);
  });

  it("cannot be emptied or made enormous", () => {
    ladder("new", "--json", "Shop");
    expect(ladder("rename", "--json", "shop", "   ").type).toBe("error");
    expect(ladder("rename", "--json", "shop", "x".repeat(81)).type).toBe("error");
    expect(registered().shop?.title).toBe("Shop");
  });
});

describe("removing a project", () => {
  it("deletes one that ladder made, with what ladder kept about it, and leaves the others alone", () => {
    ladder("new", "--json", "Shop");
    ladder("new", "--json", "Shop 2");
    const paths = pathsUnder(home);
    const saved = (project: string): void => {
      mkdirSync(join(paths.patches, `${project}-r1`, "after"), { recursive: true });
      writeFileSync(join(paths.patches, `${project}-r1.patch`), "diff");
      writeFileSync(join(paths.patches, `${project}-r1.json`), JSON.stringify({ runId: "r1", project, patchPath: join(paths.patches, `${project}-r1.patch`), afterDir: join(paths.patches, `${project}-r1`, "after"), at: "2026" } as Partial<SavedResult>));
      mkdirSync(paths.threads, { recursive: true });
      writeFileSync(join(paths.threads, `web-${project}.json`), JSON.stringify({ id: `web-${project}`, project, turns: [] }));
      mkdirSync(join(home, "pictures", project, "set"), { recursive: true });
    };
    saved("shop");
    saved("shop-2");

    expect(ladder("remove", "--json", "shop", "--delete-files")).toEqual({ type: "removed", name: "shop", deletedFiles: true });
    expect(existsSync(join(made, "shop"))).toBe(false);
    expect(Object.keys(registered())).toEqual(["shop-2"]);
    expect(listResults(paths, "shop")).toEqual([]);
    expect(existsSync(join(paths.threads, "web-shop.json"))).toBe(false);
    expect(existsSync(join(home, "pictures", "shop"))).toBe(false);
    // A project whose name merely starts the same way keeps everything.
    expect(existsSync(join(made, "shop-2", "index.html"))).toBe(true);
    expect(listResults(paths, "shop-2")).toHaveLength(1);
    expect(existsSync(join(paths.threads, "web-shop-2.json"))).toBe(true);
    expect(existsSync(join(home, "pictures", "shop-2"))).toBe(true);
  });

  it("never deletes a folder that ladder did not make, only lets go of it", () => {
    const own = join(root, "my-own-work");
    mkdirSync(own);
    writeFileSync(join(own, "index.html"), "<!doctype html><title>mine</title><p>years of work</p>");
    expect(ladder("add", "--json", own, "--init").type).toBe("added");
    expect(String(ladder("remove", "--json", "my-own-work", "--delete-files").message)).toMatch(/did not create/);
    expect(existsSync(join(own, "index.html"))).toBe(true);
    expect(Object.keys(registered())).toEqual(["my-own-work"]);

    expect(ladder("remove", "--json", "my-own-work")).toEqual({ type: "removed", name: "my-own-work", deletedFiles: false });
    expect(readFileSync(join(own, "index.html"), "utf8")).toContain("years of work");
    expect(registered()).toEqual({});
  });

  it("will not delete outside the place ladder makes projects, whatever the record says", () => {
    ladder("new", "--json", "Shop");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "keep");
    // The record tampered with, or the projects folder itself named as a project.
    for (const path of [elsewhere, made, root]) {
      writeFileSync(join(home, "projects.json"), JSON.stringify({ shop: { path, verify: ["ladder:opens"], allowFree: true, managed: true } }));
      expect(String(ladder("remove", "--json", "shop", "--delete-files").message)).toMatch(/did not create/);
    }
    expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
    expect(existsSync(join(made, "shop", "index.html"))).toBe(true);
  });
});

it("forgetting a project that left nothing behind is not an error", () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ladder-projects-")));
  expect(() => forgetProject(pathsUnder(join(root, "nothing-here")), "shop")).not.toThrow();
  rmSync(root, { recursive: true, force: true });
});

describe("the operator's commands for published sites", () => {
  it("list sites and reports, take a site down with a reason, and put it back", async () => {
    const name = ladder("new", "--json", "Mama Put").name as string;
    const sites = new Sites(join(home, "people.db"), join(home, "sites"));
    try {
      await sites.publish("0123456789abcdef01234567", name, "mama-put", registered()[name]?.path ?? "");
      sites.report("mama-put", "/", "scam", "Sells things that never arrive\u001b[31m");
      expect(ladder("sites", "--json")).toMatchObject({ type: "sites", sites: [{ name: "mama-put", owner: "(account deleted)" }] });
      expect(ladder("reports", "--json")).toMatchObject({ type: "reports", reports: [{ site: "mama-put", reason: "scam", open: true }] });
      // Read by a person, a visitor's words cannot colour or move the terminal.
      expect(execFileSync(process.execPath, [join(HERE, "dist", "cli.js"), "reports"], { env: { ...process.env, LADDER_HOME: home }, encoding: "utf8" })).not.toContain("\u001b");
      expect(ladder("takedown", "--json", "mama-put")).toMatchObject({ type: "error" });
      expect(ladder("takedown", "--json", "no-such", "why")).toMatchObject({ type: "error" });
      expect(ladder("takedown", "--json", "mama-put", "It is a scam.")).toEqual({ type: "taken_down", site: "mama-put" });
      expect(sites.byName("mama-put")?.takenDown).toBe("It is a scam.");
      expect(ladder("reports", "--json")).toEqual({ type: "reports", reports: [] });
      expect(ladder("takedown", "--json", "mama-put", "--undo")).toEqual({ type: "put_back", site: "mama-put" });
      expect(sites.byName("mama-put")?.takenDown).toBeUndefined();
      sites.report("mama-put", "/", "other", "");
      expect(ladder("reports", "--json", "--dismiss", "mama-put")).toEqual({ type: "dismissed", site: "mama-put", reports: 1 });
    } finally {
      sites.close();
    }
  });

  it("say so plainly where nothing was ever published", () => {
    expect(ladder("sites", "--json")).toMatchObject({ type: "error", message: expect.stringContaining("nothing has been published") as string });
  });
});

describe("the domain published sites live under", () => {
  const hosted = (extra: object): (() => unknown) => () => {
    mkdirSync(root, { recursive: true });
    const base = JSON.parse(readFileSync(join(HERE, "ladder.config.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(root, "c.json"), JSON.stringify({ ...base, hosted: { nairaPerUsd: 1600, freeDailyNaira: 80, freeDailyTotalNaira: 2400, publicUrl: "https://app.example.com", ...extra } }));
    return loadConfig(join(root, "c.json")).hosted;
  };

  it("must be a domain, and not the app's own address or any part of it", () => {
    expect(hosted({ sitesDomain: "example-sites.com", reportsTo: "me@example.com" })()).toMatchObject({ sitesDomain: "example-sites.com", reportsTo: "me@example.com" });
    for (const bad of ["app.example.com", "example.com", "sites.app.example.com", "https://x.com", "Example-Sites.com", "localhost", "a..b", "x.com/y"]) expect(hosted({ sitesDomain: bad }), bad).toThrow(/sitesDomain/);
    expect(hosted({ sitesIndexed: "yes" })).toThrow(/sitesIndexed/);
    expect(hosted({ reportsTo: "not an address" })).toThrow(/reportsTo/);
  });

  it("names a second payment company only if this version can reach one, and which countries stay with Paystack", () => {
    expect(hosted({})()).toMatchObject({ topUpUsdOther: [5, 10, 20] });
    expect(hosted({ paystackCountries: ["ng", "GH"], topUpUsdOther: [5, 25] })()).toMatchObject({ paystackCountries: ["NG", "GH"], topUpUsdOther: [5, 25] });
    expect(hosted({ paystackCountries: ["Atlantis"] })).toThrow(/paystackCountries/);
    expect(hosted({ paystackCountries: [] })).toThrow(/paystackCountries/);
    expect(hosted({ topUpUsdOther: [0.5] })).toThrow(/topUpUsdOther/);
    expect(hosted({ payments: "paystack", chargeUsd: true, otherPayments: "anything" })).toThrow(/none is built into this version yet/);
  });
});

describe("the operator sending money back", () => {
  it("refunds through Paystack against the payments made, keeps what it is told to, and can be run again after a failure", async () => {
    mkdirSync(home, { recursive: true });
    const people = new Accounts(join(home, "people.db"), { freeDailyKobo: 0, freeDailyTotalKobo: 0 });
    const asked: { transaction: string; amount: number }[] = [];
    let failing = true;
    const bank = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        if (req.url !== "/refund" || req.headers.authorization !== "Bearer sk_test_stand-in") { res.writeHead(404); res.end("{}"); return; }
        const want = JSON.parse(body) as { transaction: string; amount: number };
        // The second payment is refused the first time round.
        if (failing && asked.length === 1) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ status: false, message: "Try later" })); return; }
        asked.push(want);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: true, data: { status: "pending" } }));
      });
    });
    await new Promise<void>((done) => bank.listen(0, "127.0.0.1", done));
    const run = (...args: string[]): Promise<Record<string, unknown>> => new Promise((done) => {
      execFile(process.execPath, [join(HERE, "dist", "cli.js"), ...args], { env: { ...process.env, LADDER_HOME: home, PAYSTACK_SECRET_KEY: "sk_test_stand-in", LADDER_PAYSTACK_URL: `http://127.0.0.1:${(bank.address() as AddressInfo).port}` }, encoding: "utf8" }, (_err, stdout) => done(JSON.parse(stdout.trim().split("\n").pop() || "{}") as Record<string, unknown>));
    });
    try {
      const ada = people.signIn("ada@example.com", people.newCode("ada@example.com"))?.account.id ?? "";
      const pay = (kobo: number): string => { const ref = people.startPayment(ada, kobo); people.confirmPayment(ref, kobo, "NGN"); return ref; };
      const first = pay(50_000);
      await new Promise((r) => setTimeout(r, 5));
      const second = pay(150_000);
      const id = people.askRefund(ada)?.id ?? 0;
      expect(await run("refunds", "--json")).toMatchObject({ type: "refunds", refunds: [{ id, email: "ada@example.com", kobo: 200_000 }] });
      expect(await run("refund", "--json", "99")).toMatchObject({ type: "error" });
      expect(await run("refund", "--json", String(id), "--less", "5000")).toMatchObject({ type: "error" });

      const stuck = await run("refund", "--json", String(id), "--less", "100");
      expect(stuck).toMatchObject({ type: "error", message: expect.stringContaining("₦1,500 was sent before that") as string });
      expect(people.refundAsked(ada)).toMatchObject({ sentKobo: 150_000 });
      expect(await run("refund", "--json", String(id), "--decline", "no")).toMatchObject({ type: "error" });

      failing = false;
      expect(await run("refund", "--json", String(id), "--less", "100")).toEqual({ type: "refunded", id, sentKobo: 190_000, keptKobo: 10_000, returnedKobo: 0 });
      expect(asked).toEqual([{ transaction: second, amount: 150_000, currency: "NGN" }, { transaction: first, amount: 40_000, currency: "NGN" }]);
      expect(people.allowance(ada).balanceKobo).toBe(0);
      expect(await run("refunds", "--json")).toEqual({ type: "refunds", refunds: [] });

      // A payment taken by a company this version cannot reach is not sent to Paystack, and is not marked as sent.
      const elsewhere = people.startPayment(ada, 70_000, "elsewhere");
      people.confirmPayment(elsewhere, 70_000, "NGN", "elsewhere");
      const lost = people.askRefund(ada)?.id ?? 0;
      expect(await run("refund", "--json", String(lost))).toMatchObject({ type: "error", message: expect.stringContaining('taken through "elsewhere"') as string });
      expect(people.refundAsked(ada)).toMatchObject({ sentKobo: 0 });
      expect(asked).toHaveLength(2);
      expect(await run("refund", "--json", String(lost), "--decline", "Sent back by hand")).toMatchObject({ type: "refund_declined", returnedKobo: 70_000 });
      people.charge(ada, 70_000, 1, "used up");

      // Declining gives it back to spend.
      pay(50_000);
      const next = people.askRefund(ada)?.id ?? 0;
      expect(await run("refund", "--json", String(next), "--decline", "Ask again next month")).toEqual({ type: "refund_declined", id: next, returnedKobo: 50_000 });
      expect(people.allowance(ada).balanceKobo).toBe(50_000);
      expect(asked).toHaveLength(2);
    } finally {
      people.close();
      bank.closeAllConnections();
      bank.close();
    }
  });
});
