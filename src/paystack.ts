import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Taking a payment through Paystack (https://paystack.com/docs/api), with no
 * library: three things are needed and each is one request or one hash.
 *
 * The rule the rest of the code relies on: money is added to a balance only
 * after Paystack itself has said, to this server, that a payment this server
 * started was paid in full. Nothing a browser says is believed, since the
 * person paying controls the browser.
 */

export interface Paid { paid: boolean; kobo: number; currency: string }

export interface Payments {
  /** Starts a payment and returns the address of Paystack's page where the person pays. */
  start(email: string, kobo: number, reference: string, returnTo: string, currency?: string): Promise<string>;
  /** Asks Paystack what became of a payment. */
  verify(reference: string): Promise<Paid>;
  /** Sends part or all of a payment back to whoever paid it. Paystack takes a few working days to deliver it. */
  refund(reference: string, kobo: number, currency?: string): Promise<void>;
  /** True if a notice really came from Paystack: it signs each one with the secret key. */
  signed(raw: Buffer, signature: string | undefined): boolean;
}

export function paystack(secretKey: string, base = process.env.LADDER_PAYSTACK_URL ?? "https://api.paystack.co"): Payments {
  const ask = async (path: string, init: RequestInit = {}): Promise<Record<string, unknown>> => {
    const res = await fetch(base + path, { ...init, headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => ({}))) as { status?: unknown; data?: unknown; message?: unknown };
    if (!res.ok || body.status !== true || typeof body.data !== "object" || body.data === null) throw new Error(`Paystack answered ${res.status}${typeof body.message === "string" ? `: ${body.message}` : ""}`);
    return body.data as Record<string, unknown>;
  };
  return {
    async start(email, kobo, reference, returnTo, currency = "NGN") {
      const data = await ask("/transaction/initialize", { method: "POST", body: JSON.stringify({ email, amount: kobo, currency, reference, callback_url: returnTo }) });
      const url = data.authorization_url;
      // The person is sent to this address, so it must be Paystack's own and nothing else.
      if (typeof url !== "string" || !URL.canParse(url) || new URL(url).protocol !== "https:") throw new Error("Paystack gave no page to pay on");
      return url;
    },
    async verify(reference) {
      const data = await ask(`/transaction/verify/${encodeURIComponent(reference)}`);
      return { paid: data.status === "success", kobo: typeof data.amount === "number" ? data.amount : 0, currency: typeof data.currency === "string" ? data.currency : "" };
    },
    async refund(reference, kobo, currency = "NGN") {
      if (!Number.isInteger(kobo) || kobo <= 0) throw new Error("a refund must be a whole number of kobo, more than zero");
      await ask("/refund", { method: "POST", body: JSON.stringify({ transaction: reference, amount: kobo, currency }) });
    },
    signed(raw, signature) {
      if (typeof signature !== "string") return false;
      const ours = Buffer.from(createHmac("sha512", secretKey).update(raw).digest("hex"));
      const theirs = Buffer.from(signature.trim().toLowerCase());
      return ours.length === theirs.length && timingSafeEqual(ours, theirs);
    },
  };
}

/** What a notice from Paystack says was paid, or undefined if it is about something else. */
export function paidNotice(raw: Buffer): { reference: string; kobo: number; currency: string } | undefined {
  try {
    const body = JSON.parse(raw.toString("utf8")) as { event?: unknown; data?: { reference?: unknown; amount?: unknown; currency?: unknown; status?: unknown } };
    const d = body.data;
    if (body.event !== "charge.success" || d === undefined || d.status !== "success" || typeof d.reference !== "string" || typeof d.amount !== "number" || typeof d.currency !== "string") return undefined;
    return { reference: d.reference, kobo: d.amount, currency: d.currency };
  } catch {
    return undefined;
  }
}
