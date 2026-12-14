# Ladder AI

Sends a coding task to the cheapest model that might manage it, checks the
result against the project's own tests, and moves up to a stronger model only
when the tests fail. Built on [OpenCode](https://opencode.ai), which does the
actual editing.

Requires Node 22+, git and OpenCode (`npm i -g opencode-ai`), on macOS or Linux.
Linux also needs bubblewrap (`sudo apt install bubblewrap`). On Windows, run it
inside WSL.

## Setup

```bash
pnpm install && pnpm build && npm link     # puts `ladder` on your PATH
cp .env.example .env                       # then paste your OpenRouter key into .env
ladder add ~/Projects/my-app               # register a project; its checks are detected
ladder doctor my-app                       # confirm those checks pass on a clean copy
ladder models                              # see which models are usable right now
```

Without an OpenRouter key, only OpenCode's built-in free models run. Never put
a real key in `.env.example`: that file is committed.

## Use

```bash
ladder run my-app "Add tests for src/lib/phone.ts"
ladder run . "Tidy the date helpers"            # "." = the registered project you are in
ladder run my-app "Fix the failing payout test" --failing-ok
ladder run my-app "Rework the pricing engine" --start mid
ladder plan my-app "Add rate limiting"           # see how it would do it first; changes nothing
ladder apply my-app                             # apply the latest passing patch
ladder undo my-app                              # take the last applied patch back out
ladder restore my-app                           # bring back the last result you discarded
ladder pr my-app                                # push it on a new branch and open a pull request (needs gh)
ladder login                                    # connect your OpenRouter account in the browser
ladder models my-app                            # each model: free or its price, ready or why not
ladder stats                                    # spend, free quota, pass rate per model
```

### Starting from nothing

```bash
ladder new "Mama's Kitchen" --allow-free        # creates a web project in ~/ladder-projects
ladder run mama-s-kitchen "A page for my food business, with a menu and a WhatsApp button"
ladder add ~/old-site --init                    # or: a folder you have that is not in git
```

Neither needs tests or git. A project with no tests is checked by opening its
pages in a hidden browser: an error, a missing file, a blank page or one that
never finishes loading goes back to the model to fix. With no browser
installed its files are read for mistakes instead, which catches less.
`LADDER_BROWSER` names a browser to use, or `off`.

Ladder AI keeps the history of a project it started. A change that works is
kept at once as a save point, along with any edits of your own; `ladder undo`
takes the last one back out, `ladder versions` lists them all, and
`ladder back <project> --to <version>` returns to any of them. To choose where
new projects go, set `LADDER_PROJECTS_DIR`.

### Programs, not only pages

```bash
ladder new "Class Marks" --kind python --allow-free    # or --kind javascript
ladder run class-marks "Read marks from the input, one on each line, and print the average"
ladder exec class-marks --input "72
45
90"                                                    # runs it and shows what it prints
```

A program starts with one small working example and one test, and needs
nothing installed beyond Python 3 or Node.js themselves. Every change must
pass the program's tests before it is kept, and the model is asked to add
tests for what it builds.

`ladder exec` runs the version that was last saved, the same way checks are
run: on a throwaway copy, inside the sandbox, with no network and none of your
keys, and for at most 20 seconds. What is typed in is given to the program all
at once, so it cannot hold a back-and-forth conversation. Programs that need
packages (pip, npm) are not supported yet.

In the web app, choose **A Python program** or **A JavaScript program** when
starting a project. **Run** shows what it prints, and **Code** shows its files.

### Pictures

```bash
ladder picture mama-s-kitchen "A logo: a steaming pot"          # three drawings to choose from
ladder picture mama-s-kitchen "A plate of jollof rice" --photo   # three photos, about 3 cents
ladder use-picture mama-s-kitchen --id <id> --pick 2             # save one into pictures/
```

A drawing is an SVG written by the same models that write code, so it can be
free, and it is tiny to download. Every drawing is checked piece by piece, and
one containing anything but shapes and text is thrown away. A photo needs
OpenRouter credit; what it will cost is checked against your budget first. To
use another image model, set it in the config:

```json
"photos": { "model": "black-forest-labs/flux-3-image-klein", "usdEach": 0.009 }
```

**Your own photos.** In the web app, **+** then **Add your own photo** takes a
picture from the phone or computer, and a new project can start with one, so
"use the photo attached" works from the first message. The photo is made
smaller on the device before it is sent (a phone's 5 MB picture becomes about
100 KB, which every visitor to the page would otherwise pay for), and the
server removes what the camera wrote into it, such as where it was taken. The
models that write pages cannot see a picture, so you are asked what it shows
and they are told that in words. JPEG only, up to 30 pictures a project.

`usdEach` is only for the budget check; what is recorded is what OpenRouter
says it charged.

### Questions and conversations

```bash
ladder ask my-app "Where is the checkout total calculated?"   # reads the code, changes nothing
ladder run --thread pricing my-app "Add a bulk discount"      # start a conversation
ladder ask --thread pricing my-app "What did you change?"     # it remembers, and sees the proposal
ladder run --thread pricing my-app "Also cap it at 20%"       # builds on the earlier proposal
```

For anything that is not about a project, there is a general assistant:

```bash
ladder chat "Explain recursion with a small Python example"   # no project needed; it remembers the conversation
```

It answers from what the model knows: it cannot look things up online, read your files or run code. It is the **Chat** row in the web app. It uses the same models and budget as everything else, and free models are allowed, so keep private details out of it.

`ask` runs the agent with editing and the shell switched off. With `--thread`,
each message is shown the earlier ones. A follow-up change starts from the
proposal still waiting for review and replaces it with the two combined, so
there is one result to review; if you had already applied the earlier one, the
follow-up contains only the new work.

A passing run saves a patch and prints what changed. Nothing is written to the
project until you run `ladder apply`, which checks the patch applies cleanly
first and leaves the changes uncommitted for you to review.

Ctrl-C stops the agent, records what was spent and removes the working copy.

## How it decides

1. **Catalogue.** Prices and availability come from OpenRouter and OpenCode,
   refreshed daily. `ladder models` shows each model as free or priced, and
   ready or why not, and flags entries that are no longer offered. A model whose price is not a fixed
   amount is never used, because it cannot be budgeted.
2. **Baseline.** Before any model runs, the untouched commit must pass its own
   checks (verified once per commit). If it does not, nothing is spent. Use
   `--failing-ok` when repairing those checks is the task.
3. **Ladder.** Tiers in the config run in order: free, cheap, mid, strong.
   Inside a tier, the model with the best record on that project goes first.
4. **Rounds.** Each model gets `roundsPerModel` tries. After a failed check it
   is shown the failure output and asked to fix it, before the next model
   starts on a fresh copy.
5. **Limits.** A run is stopped at the next model response once it passes the
   per-task or per-day budget, so it can overshoot by one response. OpenRouter's
   free daily allowance is read from your account and enforced during the run.
6. **Scoreboard.** Every attempt, including crashed and interrupted ones, is
   appended to `~/.ladder/ledger.jsonl`. A model that passes fewer than 1 in 5
   over at least 5 attempts on a project is benched there. Provider errors and
   interruptions do not count against a model; timeouts and budget stops do.

## Safety

Each attempt works on a copy, and model-written code runs inside the operating system's
sandbox.

- **The copy.** Only the files of the project's last commit are copied, to
  `~/.ladder/workspaces`. No git history, no `.git` folder, no untracked files
  (which is where `.env` normally lives). Secret-looking files that are
  committed (`.env*`, `.envrc`, `*.pem`, `*.key`) are left out too. Uncommitted
  work is not included; `ladder` says so when there is any.
- **The sandbox.** Every shell command the agent runs, and the checks
  themselves, run inside the operating system's sandbox (`sandbox-exec` on
  macOS, bubblewrap on Linux and WSL). Inside it:
  - nothing is allowed unless the rules name it: on macOS that leaves out the
    app launcher, background jobs, the keychain, the clipboard and other
    programs' controls; on Linux the sandbox has its own process list and
    cannot see `/run`, `/mnt` or `/media`;
  - no network except the computer's own loopback, so checks can start a
    server and talk to it. Ports that something was already listening on when
    the run began (your database, a proxy) are closed on macOS; on Linux the
    sandbox has a loopback of its own;
  - no writes outside the copy and temp folders. Test-runner caches
    (`node_modules/.vite` and the like) land in the copy, never in the real
    project's installed dependencies;
  - nothing under your home folder readable except the copy, the project's
    `node_modules`, language toolchains and the package managers' own caches;
  - `.env` files are unreadable: everywhere on macOS; on Linux, everywhere
    under your home folder, the project and the copy;
  - no new symbolic links in the copy, because the agent's file tools would
    follow one out of it.

  The agent never holds your API key. It gets a pass that works for one
  model, up to the task's budget, until the run ends; a key keeper on your
  machine adds the real key as each request goes out.
- **The agent's own tools** (read, edit, search) are restricted by OpenCode's
  permission rules rather than the sandbox: no files outside the copy, no
  `.env`, no web access, no sub-agents, shell limited to the project's check
  commands. Project-level and global OpenCode config is switched off for these
  runs so a file in the repository cannot loosen the rules, and your personal
  `~/.claude/CLAUDE.md` is not sent. Two things would widen those rules, so
  ladder closes both: a link in the copy that points outside it (committed
  ones are left out; an attempt that makes one is thrown away), and a git
  repository above `~/.ladder` (ladder refuses to run and says where to move
  its folder).
- **Gaming the checks.** A pass in which the model edited existing tests, test
  scripts, runner config or snapshots is reported with a warning and does not
  count towards that model's pass rate.
- **Free models are opt-in per project** (`--allow-free`). Free endpoints may
  log or train on what they are sent.

### What this does not protect against

- The agent process itself needs the network. It holds only a temporary pass,
  not your API key, but its file access
  is limited by OpenCode's rules, not by the operating system. Use a key with a
  spending limit.
- On macOS, DNS lookups still work inside the sandbox, which is a slow
  channel for leaking small amounts of data from the copy.
- On macOS, code in the sandbox can read the command line and start-up
  environment of your other running programs. Ladder keeps its own key out
  of reach, but a token you exported in a shell that is still running a
  program is visible. The Linux sandbox does not have this gap.
- On macOS, a local service that starts listening after a run has begun is
  reachable by that run.
- On Linux, a `.env` file kept outside your home folder and the project
  (under `/srv` or `/opt`, say) is not hidden by name.
- `"sandbox": "relaxed"` goes back to the older rules, which allow
  everything except what is named: the app launcher, the keychain and local
  services are within reach again. It exists for projects whose checks need
  something the strict rules refuse (a browser test, say).
- `"sandbox": "off"` removes all of the sandbox protections, and then
  dependencies loaded through the linked `node_modules` can read the real
  project's `.env`. `ladder` refuses to run on a system with no sandbox unless
  this is set explicitly.
- Windows is supported only inside WSL, because Windows itself has no
  equivalent sandbox.

### When checks fail only inside the sandbox

`ladder doctor` runs the checks sandboxed. "Operation not permitted" usually
means they read something under your home folder: add that path to
`sandboxAllowRead` in the config. Checks that need the internet or a real
database cannot run here by design; give the project a check command that
does not.

## Privacy

ladder sends nothing to its authors: no usage figures, no crash reports, no code.

Your code and your prompts go only to the model providers on your ladder:

- **OpenRouter**, when a model id starts with `openrouter/`, under your own account and its privacy settings.
- **OpenCode's own service**, for the built-in models that need no account (`opencode/...`). That is a third party too.
- **Your own endpoints**, if you configure any.

Free models may log what they are sent or train on it. That is why they are off for a project until you allow them.

Everything else stays on your computer, in `~/.ladder`: the list of projects, what each attempt cost, saved changes and conversations. The folder is readable only by you.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Files

| Where | What |
|---|---|
| `ladder.config.json` | Default budget, tiers, timeouts. Copy to `~/.ladder/config.json` to override. |
| `~/.ladder/projects.json` | Registered projects (`ladder add`, or edit by hand). |
| `~/.ladder/ledger.jsonl` | Every attempt: model, outcome, cost, tokens. |
| `~/.ladder/patches/` | Passing patches. |
| `.env` or `~/.ladder/.env` | `OPENROUTER_API_KEY`. |

Set `LADDER_HOME` to use a different folder than `~/.ladder`.

## Your own models (custom endpoints)

Any server that speaks the OpenAI chat API can be a rung on the ladder: Ollama
or vLLM on your own machine, a box on the office network, or compute someone
lends you. Add it to `~/.ladder/config.json` (copy `ladder.config.json` there
first) and name its models in a tier:

```json
"endpoints": [
  {
    "name": "mybox",
    "baseUrl": "http://localhost:11434/v1",
    "models": [{ "id": "qwen3-coder" }]
  },
  {
    "name": "lender",
    "baseUrl": "https://gpu.example.com/v1",
    "apiKeyEnv": "LENDER_KEY",
    "private": false,
    "models": [{ "id": "kimi-k3", "inputUsdPerM": 0.2, "outputUsdPerM": 0.8 }]
  }
],
"ladder": [{ "name": "own", "models": ["mybox/qwen3-coder"] }, ...]
```

- `apiKeyEnv` is the *name* of an environment variable (put the key itself in
  `~/.ladder/.env`). The key is never written to a config file and is removed
  from the environment of commands the model runs.
- `private` says whether you trust the operator with any project's code. It
  defaults to true for a server on this machine and false for anything else.
  A non-private endpoint is used only on projects registered with
  `--allow-free`, the same rule as public free models.
- Anything off this machine must use `https`.
- Prices default to 0. Give real prices for a paid endpoint so the budget
  limits apply to it.

## The web app (early)

`ladder serve` opens Ladder AI in a browser, laid out for a phone first. It is the same engine with the same rules: a change is tested on a copy first. In a project Ladder AI looks after, a change that works is then kept, with Undo; in any other project nothing reaches your files until you tap Apply.

```sh
ladder serve                    # this computer only: http://127.0.0.1:4477
ladder serve --host 0.0.0.0     # also reachable from a phone on the same Wi-Fi
```

The terminal prints an 8-character pairing code. Type it into the page once and that browser stays connected for 30 days; each code works for one device, and a new one is printed after every use.

What it does today: start a project from a description, watch it working beside the conversation, undo a change or go back to any version, ask for pictures, pick a project, Change / Plan / Ask, watch each model's progress, read the changes, Apply, Discard, Undo, and see which models are free, which are ready, and what is left for the day. A task keeps running if the phone sleeps or the connection drops; the page catches up when it comes back.

What to know before using it:

- The projects and the work stay on the computer running `ladder serve`. The page is only a remote control.
- With `--host 0.0.0.0` the connection is **not encrypted**. Use it on a network you trust, never on public Wi-Fi.
- One task runs at a time.
- **Code** shows the saved files of any project Ladder AI looks after, to read. Editing them by hand is done on your own computer: download the project.
- Conversations are kept on the computer running `ladder serve` (in `~/.ladder/feeds`), not in the browser. Each project has one conversation, shared by every paired device.
- **Chat** is one more conversation, about no project. It is kept the same way, and **Start a new chat** deletes it.
- The preview shows plain web pages (HTML, CSS and JavaScript). Projects that need a build step or a server of their own cannot be previewed yet.
- A preview is cut off from the internet, and what it saves (localStorage) lasts only until it is closed.
- Connecting an OpenRouter account, adding existing folders and opening pull requests are still done from the terminal or the editor panel.

## Running it for other people (early)

On your own computer the agent is trusted with your files and held back by its
own rules. For requests from strangers that is not enough, so on Linux the
agent itself can be sealed. Add `"sealAgent": true` to the config:

- it runs in a box (bubblewrap) with no network, an empty home folder, and no
  project but its working copy;
- its only way out is a socket to the key keeper, which lets it ask the one
  model it was given, within the task's budget, and nothing else;
- models that need no key (OpenCode's built-in free ones) cannot be used
  sealed, because they need the open internet.

A sealed agent is also held to limits, so one request cannot take the machine
from everyone else. The defaults, which `"limits"` in the config changes:

```json
"limits": { "memoryMb": 1536, "cpus": 1, "processes": 512, "diskMb": 500 }
```

- memory, processor time and the number of processes are capped by the Linux
  kernel (control groups, version 2). A job over its memory is stopped, with
  everything it started; scratch files in `/tmp` count as memory;
- the working copy is measured every second or two and the job is stopped
  when it passes `diskMb`. No single file can be larger than that, but a job
  writing many files fast can overshoot for a moment before it is stopped, so
  leave some room on the disk;
- time was already capped (`attemptTimeoutMinutes`, `verifyTimeoutMinutes`).

The checks, and the hidden browser that opens the pages, run under the same
limits as the agent. The kernel only lets ladder
set limits inside a control group of its own, so run it as a systemd service
with `Delegate=yes`, as an ordinary user and never as root:

```ini
[Service]
User=ladder
ExecStart=/usr/bin/ladder serve --jobs 2
Delegate=yes
Restart=on-failure
```

Where limits are asked for and cannot be enforced, `ladder serve` says so and
does not start. `"limits": "off"` removes them, and has to be written out.

`ladder serve --jobs 3` lets three projects be worked on at once; others wait
in line. Allow `memoryMb` for each job at once, plus about 1 GB for the system.

### Setting up a server

`deploy/` turns a fresh **Debian 12** server into a running service in one
command (other systems are refused, not guessed at; Ubuntu 24.04 in
particular stops ordinary users from making the boxes jobs run in):

```bash
git clone https://github.com/geezzzyy/ladder-ai.git && cd ladder-ai
sudo sh deploy/setup.sh app.example.com "Ladder AI <signin@example.com>"
```

Add a third argument, a **second domain** you own (`example-sites.com`), to
let people publish what they make; see "Publishing" below.

It creates an unprivileged `ladder` user, installs what is needed, puts
ladder in `/opt/ladder` (owned by root, so the service cannot change its own
program), writes the systemd service, sets up https through Caddy, opens the
firewall for ssh and the web only, and backs up accounts and projects every
night to `/var/backups/ladder`, kept for 14 days. It puts no keys on the
machine: it ends by telling you where yours go. Run it again at any time; it
keeps an existing config and never touches people's work.
`sudo sh /opt/ladder/deploy/update.sh` takes a backup and moves to the
newest version.

The backups are on the same machine. To survive losing the machine, write an
rsync destination (`user@host:folder`) into `/etc/ladder-backup-target`.

### Accounts

Add `"hosted"` to the config and `ladder serve` stops using a pairing code:
each person signs in with their email address and a code sent to it, and has
projects, conversations and spending of their own.

```json
"hosted": {
  "nairaPerUsd": 1600,
  "margin": 1.3,
  "freeDailyNaira": 80,
  "freeDailyTotalNaira": 2400,
  "publicUrl": "https://app.example.com",
  "mailFrom": "Ladder AI <signin@example.com>"
}
```

- **Kept apart.** Each account is a folder of its own under
  `~/.ladder/people/`, laid out like a personal ladder, and every command for
  a person runs in theirs. Sealed jobs and their checks cannot see the home
  folder at all, so one person's job cannot read another's work. Ladder
  refuses to start in this mode without `"sealAgent": true`, job limits, the
  sandbox, and its records inside the home folder of the user it runs as.
- **Signing in.** No passwords. Codes last ten minutes, work once, stop after
  five wrong guesses, and are limited per address and per computer. Codes and
  sessions are stored only as hashes. Email goes through
  [Resend](https://resend.com): put `RESEND_API_KEY` in `~/.ladder/.env`.
  Without it the codes are printed in the terminal, for trying it out.
- **Spending.** Each person may use `freeDailyNaira` a day without paying;
  what they have paid for is spent after that and does not lapse. A task's
  budget is what the person has left when it starts, and with nothing left
  only models that cost nothing are tried. People are charged what the models
  cost, at `nairaPerUsd`, times `margin`. `freeDailyTotalNaira` caps what
  everyone's free use together may cost you in a day. Money is kept in whole
  kobo, and every change to a balance is a dated line saying why.
- **One task each at a time**, and up to twelve projects each. A project
  can be renamed or deleted from the menu ("This project").
- **Encryption.** Ladder listens on this computer only; put a proxy that
  does https in front of it (Caddy does this in two lines) and name the
  address in `publicUrl`.

- **Adding money.** Off unless `"payments": "paystack"` is in `hosted`, with
  `PAYSTACK_SECRET_KEY` in `~/.ladder/.env` (a key starting `sk_test_` moves
  no real money). People choose one of `topUpNaira` (default ₦500, and
  what $2, $10 and $20 come to at `nairaPerUsd`) and pay on Paystack's own page, so no card details come near ladder.
  A balance grows only when Paystack itself tells this server that a payment
  this server started was paid in full, in naira: by a signed notice, or when
  ladder asks on the person's return. The same payment is never added twice.
  In Paystack's dashboard set the webhook address to
  `https://<your address>/api/paystack/notice`.

- **Taking work away.** "Download as a zip file", under "This project",
  gives a person every file of the project's current version.

- **Terms and privacy.** `"termsUrl"` and `"privacyUrl"` in `hosted` are
  linked from the sign-in screen. `legal/` holds drafts of both, written to
  match what the code keeps and sends; they need a lawyer's review and your
  details before use.
- **Leaving.** A person can delete their account from "Models and spending"
  by typing their address. Their projects, conversations, pictures, sign-in
  and address are removed for good. The list of their payments stays, with no
  address on it, and any paid balance left is given up (they are told first).

### Publishing

Add `"sitesDomain": "example-sites.com"` to `hosted` and people can put a
project on the internet from "This project": they choose a name, and the page
is public at `https://<name>.example-sites.com`.

- **A second domain, not the app's.** Published pages are written by a model
  for a stranger. At an address under the app's own domain, a browser would
  let such a page interfere with people's sign-in to the app. Ladder refuses
  a `sitesDomain` that is the app's address or part of it, but it cannot tell
  that `sites.example.com` and `app.example.com` are one registration: use a
  separately registered domain. Point `*.example-sites.com` at the server.
- **A copy of one saved version.** Publishing copies the project's current
  version to `~/.ladder/sites/<name>/`. Work in progress and later changes
  are not public until the person publishes again. Only what a web page is
  made of is copied: no hidden files, keys, source files or links.
- **Pages that keep to themselves.** A published page may load from and send
  to its own address only. A form cannot post anywhere and scripts cannot
  send anything in the background, so contact forms do not work; links do,
  including WhatsApp links. **This does not make a harmful page harmless:**
  a page can still link or redirect a visitor to another site, and no server
  setting can prevent that. Reports and take-downs are what deal with it.
- **Reports.** Every published page gets a "Made with Ladder AI · Report
  this page" line at its foot. A hostile page can hide the line with its own
  styles, but the form is always at `/_ladder/report` on every site. Reports
  are kept for a year (`"reportsKeepDays"` changes that) and then deleted,
  and emailed if `"reportsTo": "you@example.com"` is set (one message an
  hour for each site at most). Nothing about the person reporting
  is stored.
- **Taking a site down.** Run these as the service's user
  (`sudo -u ladder ladder …`); they work while the service is running:

  ```bash
  ladder reports                          # what visitors have reported
  ladder sites                            # every site and whose it is
  ladder takedown mama-put "It copies a bank's sign-in page."
  ladder takedown mama-put --undo
  ladder reports --dismiss mama-put       # leave it up
  ```

  A site taken down shows "This site has been taken down" at once. Its owner
  sees the reason in the app and cannot publish anything until you undo it.
  Deleting and re-creating an account gets round that stop; the name itself
  stays out of use.
- **Limits.** Three sites each, 20 MB and 2,000 files a site, and names that
  could pass for a bank, a well-known company or the service are refused.
- **Search engines** are asked not to list published sites
  (`"sitesIndexed": true` changes that). Keep it off until you have seen
  what people publish: it lowers what abuse can gain, and protects the
  domain's name.
- **Certificates.** `deploy/setup.sh` sets Caddy to fetch a certificate for
  each site the first time it is visited, after asking ladder whether the
  name is a real site. Let's Encrypt issues about 50 certificates a week for
  one domain, so at most that many new sites a week can go live this way.
- **Clean-up.** Unpublishing, deleting the project or deleting the account
  takes the site off the internet and frees its name.

To try it on one computer, use `"sitesDomain": "sites.localhost"`: browsers
open `http://<name>.sites.localhost:4477` without any set-up.

- **Other countries.** `"chargeUsd": true` in `hosted` asks each new person
  where they are. In Nigeria they pay in naira as before. Everywhere else
  they are charged in US dollars (`topUpUsd`, default 2, 10 and 20) and see
  roughly what each price is in their own currency, at a rate fetched once a
  day from open.er-api.com and kept in `~/.ladder/rates.json`. Those rates
  are for showing only: what people pay is the dollar price, and the naira
  price is yours to set with `nairaPerUsd`. Dollar balances are counted in
  hundredths of a cent, so a task costing a fraction of a cent is charged
  exactly. The free allowance is the same value in both, and one daily total
  covers everyone. A person can change country, but not currency while they
  hold a paid balance: it is never converted. **Dollars must be enabled for
  your business at Paystack** (it needs a dollar domiciliary account), and
  people paying need a card that works for international payments.
- **Not resting on Paystack alone.** Payments go through a "rail"
  (`src/rails.ts`): one company that starts a payment, confirms it and sends
  it back. Paystack is one. A second can serve everyone outside
  `"paystackCountries"` (Africa unless you list others), offering the amounts
  in `"topUpUsdOther"` ($5, $10 and $20: such companies take a fixed fee from
  every payment, which would eat most of $2). Every payment records which
  company took it; only that company's word adds it to a balance, and a
  refund goes back through it. **No second company is built in yet**: one is
  added as a file of its own and a line in `OTHER_RAILS`, then named in
  `"otherPayments"`. Until then everyone pays through Paystack. A second
  company's notices arrive at `/api/pay/<its name>/notice`.
- **Money back.** Where payments are on, a person with a paid balance can
  ask for it back from "Models and spending". The balance is set aside at
  once, so it cannot be spent while it waits. You decide:

  ```bash
  ladder refunds                       # who is waiting
  ladder refund 3                      # send it back through Paystack
  ladder refund 3 --less 50            # the same, keeping ₦50 for the fee
  ladder refund 3 --decline "<why>"    # return it to their balance
  ```

  Paystack returns money only to the payment it came from, so ladder sends it
  against the person's payments, newest first. Money you added by hand has
  no payment to go back to and returns to their balance. If Paystack refuses
  part-way, what went through stays recorded and running the command again
  sends only the rest. Nothing is ever sent without you typing the command.
- **A copy of everything.** "Download everything of mine", in the same
  place, is one zip of the person's projects, conversations, the list of
  their tasks and what each cost, and their payments.

Treat
this as a pilot with people you know until it has run on a real server. Check that your model provider's terms let you charge other people
for access before turning payments on.

## The editor panel

`extension/` is a VS Code extension (it also runs in Antigravity, Cursor and
Windsurf) that puts the same engine in a side panel: a Ladder icon in the
activity bar, a conversation with **Change**, **Plan** and **Ask** modes, the
models shown as rungs while they work, and Apply / View changes / Pull request
/ Discard on each result. "View changes" opens the editor's own side-by-side
diff. The packaged extension carries the engine inside it.

```bash
cd extension && pnpm install && pnpm run package
code --install-extension ladder.vsix --force   # or your editor's own launcher in place of "code"
```

Then reload the editor window. Build the engine first (`pnpm build` in the
repository root), because packaging copies it into the extension; every protection described under Safety applies
unchanged. `extension/media/dev-harness.html` shows the panel in a browser
with simulated runs, for working on its appearance.

## Using OpenCode directly in the IDE

The OpenCode extension works in Antigravity and VS Code: open its panel, or
run `opencode` in the integrated terminal. That is separate from `ladder`: it
uses whichever model you pick, edits your real files, and has none of the
protections above. To use OpenRouter models there, run
`opencode providers login` once.

## Development

```bash
pnpm typecheck && pnpm test && pnpm build
```

The integration tests in `src/engine.test.ts` drive the whole engine with a
fake agent, so they cost nothing and need no network. `src/router.ts` holds
the routing decision as a pure function so it can later sit behind an API.
