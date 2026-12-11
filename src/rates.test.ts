import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chargedIn, placeOf, PLACES } from "./places.js";
import { Rates } from "./rates.js";

let dir: string;
let source: Server;
let url: string;
let answer: { status: number; body: unknown };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ladder-rates-"));
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`A${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`, i + 1]));
  answer = { status: 200, body: { result: "success", rates: { ...many, KES: 129.5, NGN: 1600, EUR: 0.92, bad: 3, XXX: -1, YYY: "7", ZZZ: 1e12 } } };
  source = createServer((_req, res) => { res.writeHead(answer.status, { "Content-Type": "application/json" }); res.end(JSON.stringify(answer.body)); });
  await new Promise<void>((done) => source.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(source.address() as AddressInfo).port}/`;
});
afterEach(() => { source.closeAllConnections(); source.close(); rmSync(dir, { recursive: true, force: true }); });

describe("the day's exchange rates", () => {
  it("are fetched, kept in a file, and anything that is not a sensible rate is left out", async () => {
    const rates = new Rates(join(dir, "rates.json"), url);
    expect(rates.of("KES")).toBeUndefined();
    expect(rates.of("USD")).toBe(1);
    await rates.refresh();
    expect(rates.of("KES")).toBe(129.5);
    for (const no of ["bad", "XXX", "YYY", "ZZZ", "QQQ"]) expect(rates.of(no), no).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, "rates.json"), "utf8"))).toMatchObject({ rates: { EUR: 0.92 } });
  });

  it("stay as they were when the service is down or sends next to nothing", async () => {
    const file = join(dir, "rates.json");
    await new Rates(file, url).refresh();
    const later = new Rates(file, url);
    expect(later.of("KES")).toBe(129.5);
    answer = { status: 503, body: {} };
    await expect(later.refresh()).rejects.toThrow(/503/);
    answer = { status: 200, body: { rates: { KES: 1 } } };
    await expect(later.refresh()).rejects.toThrow(/too little/);
    expect(later.of("KES")).toBe(129.5);
  });
});

describe("countries", () => {
  it("are charged in naira in Nigeria and in dollars everywhere else", () => {
    expect(chargedIn(placeOf("ng") ?? PLACES[1]!)).toBe("NGN");
    for (const code of ["KE", "IN", "BR", "GB", "ZZ"]) expect(chargedIn(placeOf(code)!), code).toBe("USD");
    expect(placeOf("KE")?.currency).toBe("KES");
    for (const no of ["", "XX", 5, undefined, "Kenya"]) expect(placeOf(no)).toBeUndefined();
    expect(new Set(PLACES.map((p) => p.code)).size).toBe(PLACES.length);
  });
});
