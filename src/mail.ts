/** Sends one plain email through Resend (https://resend.com): one HTTPS request, no library. */
export function resendMail(apiKey: string, from: string, url = process.env.LADDER_RESEND_URL ?? "https://api.resend.com/emails"): (to: string, subject: string, text: string) => Promise<void> {
  return async (to, subject, text) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`the mail service answered ${res.status}`);
  };
}

/** Sends a sign-in code. The code is the only secret in the message and is never written to a log. */
export function resendSender(apiKey: string, from: string, url?: string): (email: string, code: string) => Promise<void> {
  const mail = resendMail(apiKey, from, url);
  return (email, code) => mail(email, `${code} is your Ladder AI sign-in code`, `Your Ladder AI sign-in code is ${code}\n\nIt works once, for the next 10 minutes. If you did not ask for it, you can ignore this message: nobody can sign in without it.\n`);
}
