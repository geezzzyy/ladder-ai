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
| 3 | Refund of unused paid balance. | Refunded on request, less the payment processor's fee, if asked for before the account is deleted | Deleting an account gives up the balance, after a warning. Refunds are made by hand in Paystack's dashboard |
| 4 | Where the server is. This decides whether personal data leaves Nigeria, which the law puts conditions on. | `[SERVER COUNTRY]` | Depends on the server you rent |
| 5 | Whether to register with the Nigeria Data Protection Commission, and whether a data protection officer is needed. | Not stated | n/a. Ask the lawyer; it depends on how many people's data is handled |
| 6 | The cap on liability. | What the person paid in the three months before the claim, or ₦10,000, whichever is more | n/a |

## Where the drafts promise something the service cannot yet do by itself

- **A copy of your data on request.** There is no export button. Until there
  is, a request means someone zipping the person's folder by hand.
- **Deleted work leaves the backups within 14 days.** True only while the
  backup script's 14-day setting is kept, and only for the copy on the
  server; an off-site copy needs the same rule.
- **Taking down content.** There is no screen for it; it is done by hand.
