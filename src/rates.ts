import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * The day's exchange rates, for SHOWING a dollar price in someone's own
 * currency. Nobody is ever charged by these: what people pay is set in
 * dollars and in naira by the operator, in the config. So a wrong or missing
 * rate can make a shown figure wrong or absent, and nothing worse.
 *
 * Fetched once a day from a public service and kept in a file, so a restart
 * or a day when the service is down still has yesterday's. The request
 * carries nothing about anyone.
 */
export class Rates {
  private perUsd: Record<string, number> = {};
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly file: string, private readonly url = process.env.LADDER_RATES_URL ?? "https://open.er-api.com/v6/latest/USD") {
    if (existsSync(file)) {
      try { this.perUsd = clean((JSON.parse(readFileSync(file, "utf8")) as { rates?: unknown }).rates); } catch { /* Fetched afresh below. */ }
    }
  }

  /** How many of a currency one US dollar is, or undefined if that is not known today. */
  of(currency: string): number | undefined {
    return currency === "USD" ? 1 : this.perUsd[currency];
  }

  async refresh(): Promise<void> {
    const res = await fetch(this.url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`the rates service answered ${res.status}`);
    const rates = clean(((await res.json()) as { rates?: unknown }).rates);
    if (Object.keys(rates).length < 20) throw new Error("the rates service sent too little to be believed");
    this.perUsd = rates;
    writeFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), rates }), { mode: 0o600 });
  }

  /** Fetches now and then daily. A failure is said once on stderr and the last known rates stay in use. */
  keepFresh(): void {
    const go = (): void => { this.refresh().catch((err: unknown) => process.stderr.write(`warning: could not fetch today's exchange rates (${err instanceof Error ? err.message : String(err)}); prices in other currencies use the last known rates.\n`)); };
    go();
    this.timer = setInterval(go, 86_400_000);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); }
}

/** Only three-letter codes with a sensible positive number: this text comes from another server. */
function clean(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [code, v] of Object.entries(raw)) if (/^[A-Z]{3}$/.test(code) && typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e9) out[code] = v;
  return out;
}
