# Terms and privacy policy for the hosted service: drafts

`terms.md` and `privacy.md` are **drafts**. They are not in force and nobody
has agreed to them. They cover the hosted Ladder AI service (the one people
sign in to), not the open-source software, which is under the Apache 2.0
licence in `LICENSE`.

They were written to match what the code does on the date at the top of each
file. Before they are used:

1. **A lawyer who practises in Nigeria must review them.** They were not
   written by one.
2. Every `[PLACEHOLDER]` must be filled in.
3. Every **Decision needed** below must be made, and the text changed to
   match.
4. If the code changes what is stored or who it is sent to, the privacy
   policy changes with it.

## Decisions needed

| # | Question | What the draft says | What the code does today |
|---|---|---|---|
| 1 | Who operates the service: you personally, or a registered business? | `[OPERATOR NAME]` | n/a |
| 2 | Minimum age. Nigerian law treats under-18s as children whose data needs a parent's or guardian's consent. | 18, or 13 to 17 with a parent's or guardian's permission | Nothing asks a person's age |
| 3 | Refund of unused paid balance. | Refunded on request, less the payment processor's fee, if asked for before the account is deleted | People ask from "Models and spending"; you send it with `ladder refund <id>`, and `--less` keeps the fee back. Deleting an account gives up a balance not asked for, after a warning |
| 4 | Where the server is. This decides whether personal data leaves Nigeria, which the law puts conditions on. | `[SERVER COUNTRY]` | Depends on the server you rent |
| 5 | Whether to register with the Nigeria Data Protection Commission, and whether a data protection officer is needed. | Not stated | n/a. Ask the lawyer; it depends on how many people's data is handled |
| 6 | The cap on liability. | What the person paid in the three months before the claim, or ₦10,000, whichever is more | n/a |
| 7 | The domain published sites live under, and how long reports about them are kept. | `[SITES DOMAIN]`, `[1 year]` | Reports are deleted after 365 days (`reportsKeepDays`) |

## Where the drafts promise something the service cannot yet do by itself

- **A copy of your data on request.** "Download as a zip file" gives a
  person each project's files. Their conversations, pictures not yet used and
  spending records are in "Download everything of mine". Pictures made but
  never put into a project are not: a request for those still means someone
  copying them out by hand.
- **Deleted work leaves the backups within 14 days.** True only while the
  backup script's 14-day setting is kept, and only for the copy on the
  server; an off-site copy needs the same rule.
- **Taking down content.** A published site is taken down with
  `ladder takedown`. Closing an account, or removing a project that was never
  published, is still done by hand.
- **Reports are kept for [1 year].** The service deletes them after 365
  days unless `"reportsKeepDays"` in the config says otherwise: make the
  policy and the setting agree.
- **"You may not hide the report line."** The service cannot enforce this:
  a page's own styles can hide it. It is a rule to act on when reported.
- **A second payment company.** The drafts name Paystack as the only company
  that takes payments. If `otherPayments` is switched on, name that company
  in the terms ("Paying") and in the privacy policy's table of who receives
  what, before anyone pays through it.
