/**
 * Sends a sign-in code by email, through Resend (https://resend.com): one
 * HTTPS request, no library. The code is the only secret in the message and
 * is never written to a log.
 */
export function resendSender(apiKey: string, from: string, url = process.env.LADDER_RESEND_URL ?? "https://api.resend.com/emails"): (email: string, code: string) => Promise<void> {
  return async (email, code) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [email],
        subject: `${code} is your Ladder AI sign-in code`,
        text: `Your Ladder AI sign-in code is ${code}\n\nIt works once, for the next 10 minutes. If you did not ask for it, you can ignore this message: nobody can sign in without it.\n`,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`the mail service answered ${res.status}`);
  };
}
