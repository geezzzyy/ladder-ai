/**
 * A rail is one company that moves money for us: Paystack, or whichever
 * second company serves the countries Paystack does not. The rest of the
 * code talks only to this shape, so that no one company is built into it,
 * and each payment remembers which rail took it: money can only be sent back
 * the way it came.
 *
 * The rule every rail must keep: money is added to a balance only after the
 * rail itself has told this server that a payment this server started was
 * paid in full. Nothing a browser says is believed, since the person paying
 * controls the browser.
 */

export interface Paid { paid: boolean; kobo: number; currency: string }

export interface Started {
  /** The rail's own page, where the person pays. */
  url: string;
  /** The rail's own name for the payment, when it does not go by ours. Kept, and handed back when the payment is checked or refunded. */
  providerRef?: string;
}

export interface Rail {
  /** Kept with every payment it takes ("paystack"). Lower-case letters only: it is also part of the address its notices are sent to. */
  readonly name: string;
  /**
   * Starts a payment of `amount` (in the smallest unit that can be paid: kobo, cents) and says where the person pays.
   * When they are done the rail must send them to `returnTo` with `?reference=<reference>` on the end.
   */
  start(email: string, amount: number, reference: string, returnTo: string, currency: string): Promise<Started>;
  /** Asks the rail what became of a payment. */
  verify(reference: string, providerRef?: string): Promise<Paid>;
  /** Sends part or all of a payment back to whoever paid it. */
  refund(reference: string, amount: number, currency: string, providerRef?: string): Promise<void>;
  /** True if a notice really came from the rail. `headers` are the request's, lower-cased. */
  signed(raw: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  /** What a notice says was paid, or undefined if it is about something else. */
  paid(raw: Buffer): { reference: string; kobo: number; currency: string } | undefined;
}

export const RAIL_NAME = /^[a-z]{2,20}$/;

/** The second rails this version knows how to reach. None yet: one is added here, with its own file, once an account with it exists. */
export const OTHER_RAILS: Record<string, (env: NodeJS.ProcessEnv) => Rail> = {};
