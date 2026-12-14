# Changelog

## 0.6.0

### Your own photos

- **Add your own photo** under the **+** button, and on the new-project form, so a first message can say "use the photo attached". A real photo of the food, the shop or the work does more for a small business page than any drawing.
- The photo is shrunk on the device before it is sent, and the server strips what the camera wrote into the file (location, date, phone model) before it is saved, because the page it goes on is public.
- You say what the photo shows. The models that build pages cannot look at pictures, so they are told in words, and use it for the alt text.

The name is now **Ladder AI**. The command is still `ladder`.

A new web app, website and look:

- The web app is rebuilt: your conversation on one side and your site, working, on the other. On a phone you switch between them.
- Each reply says in plain words what was done, and lists the details it left blank for you (a phone number, an address) with boxes to fill them in.
- In a project Ladder AI looks after, a change that works is kept at once, with **Undo**. **Versions** lists every save point and takes you back to any of them (`ladder versions`, `ladder back`).
- One message box. Pictures, plans and questions are under the **+** button.
- The conversation is kept on the computer running Ladder AI, not in the browser: a shared phone holds no one's work, every paired device sees the same conversation, and **Sign out of this device** is in the menu.
- Dialogs are the browser's own: they hold the keyboard, close on Escape and hand focus back. Screen readers hear each stage of a run, not the whole page.
- The app no longer depends on browser storage to start.
- The website is rewritten for people building their first site, with real examples.
- Editor panel: the project name no longer shrinks to one letter in a narrow panel, and no text is smaller than 12px.

Not only websites: a general assistant.

- **Chat** in the web app, and `ladder chat "<message>"`: ask anything, with no project. Questions, explanations, writing, study help. It uses the same models, the same free allowance and the same limits as everything else.
- It remembers the conversation; **Start a new chat** forgets it, on the server as well as on the screen.
- It cannot look things up online, read files or run code, and the page says so. **Build this as a project…** turns a request into a project.
- Answers show tables as tables and slanted words as slanted, in the web app and the editor panel.

Payments no longer assume Paystack:

- Each payment records which company took it. Only that company's word adds it to a balance, and a refund goes back through it.
- A second company can take payments from people outside the countries Paystack is used for (`paystackCountries`, Africa by default), with its own amounts (`topUpUsdOther`, from $5). None is built in yet, so nothing changes for anyone until one is added and named in `otherPayments`.

Programs, as well as pages:

- Start a **Python program** or a **JavaScript program** (`ladder new "<name>" --kind python|javascript`). It begins with a small working example and one test, and needs nothing installed beyond the language. Each change must pass the program's tests before it is kept.
- **Run** in the web app, and `ladder exec <project>`: runs the saved version and shows what it prints. It is run the way checks are: on a throwaway copy, in the sandbox, with no network and no keys, for at most 20 seconds. You can give it what to type in.
- **Code** in the web app shows the saved files of a project, to read.
- Not yet: programs that need packages, or that hold a back-and-forth conversation while running.

Start from an idea, with no tests and no git:

- `ladder new "<name>"`, and **New project** in the web app: creates a small web project, ready for its first message. Ladder AI looks after its history; each change you keep is a save point.
- `ladder add <path> --init` does the same for a folder you already have.
- A project with no tests is checked by opening its pages in a hidden browser (Chrome, Edge, Brave or Chromium if one is installed; otherwise its files are read for mistakes). A page that breaks goes back to the model with the reason.
- A preview cannot reach Ladder AI, the internet or anything else.
- Pictures: three drawings or photos to choose from, and the one you pick is saved into the project. Drawings are made by the same models as code, so they can be free; photos come from an image model on OpenRouter, for about a cent each.

Your key stays out of reach:

- The agent no longer holds your API key at all. It gets a pass good for one model, the task's budget and the run's time; a key keeper on your machine adds the real key as each request goes out, and offers nothing but asking that model.

Towards running it for other people (early; Linux only):

- `"sealAgent": true` in the config runs the agent itself in a box with no network, an empty home folder and no project but its working copy. Its one way out is a socket to the key keeper.
- `ladder serve --jobs <n>` works on several projects at once; the rest wait in line and are told their place.
- A sealed agent, its checks and the browser that opens its pages are held to limits on memory, processor time, processes and disk (`"limits"` in the config), so one request cannot take the machine from everyone else. A job that goes over is stopped and told why. Where the limits cannot be enforced, ladder refuses to run rather than run without them.
- Accounts (`"hosted"` in the config): people sign in to `ladder serve` with their email address and a code, and each has projects, conversations and spending of their own that nobody else can reach. Each gets a free allowance that renews daily and a paid balance in naira; a task can spend only what its owner has left.
- People with accounts can add money through Paystack (`"payments": "paystack"`; off by default). A balance grows only when Paystack confirms to the server that the full amount was paid.
- People with accounts can delete them, and everything they made, from the app.
- `deploy/setup.sh` sets up a fresh Debian 12 server to run ladder for other people: an unprivileged user, the service, https, a firewall and nightly backups.
- Publishing (`"sitesDomain"` in `hosted`; off by default): people with accounts can put a project on the internet at a name of their own under a second domain. What is public is a copy of one saved version. Published pages can load from and send to themselves only, carry a "Report this page" line, and are hidden from search engines unless `"sitesIndexed"` is set. `ladder reports`, `ladder sites` and `ladder takedown` are the operator's side of it.
- "Download as a zip file", under "This project" in the web app: every file of the project's current version. With accounts, "Download everything of mine" adds conversations, tasks and payments.
- Other countries (`"chargeUsd"` in `hosted`; off by default): people outside Nigeria are charged in US dollars and shown prices in their own currency at the day's rate. Packs are $2, $10 and $20, and the same in naira plus ₦500.
- Refunds: a person can ask for their unused paid balance back; it is set aside until the operator sends it through Paystack (`ladder refund <id>`) or declines it. `ladder refunds` lists who is waiting.
- Reports about published sites are deleted after a year (`"reportsKeepDays"`).
- Projects show the name you gave them ("Mama's Kitchen", not `mama-s-kitchen`), and can be renamed (`ladder rename`, or "This project" in the web app) and deleted (`ladder remove --delete-files`). Ladder deletes only projects it created itself; a folder you added is let go of and left untouched.

Fixed:

- `ladder pr` can be run again after the branch was pushed but the pull request could not be opened.
- A long or talkative run no longer piles up in the web server's memory.

## 0.5.0

- `ladder serve`: an early web app, laid out for phones, that drives Ladder on your own computer from any browser. Change, Plan and Ask; live progress; view, apply, discard and undo changes; the model list with what is free and what is left today.
- Protected by a one-time pairing code from the terminal; other websites and other devices without the code cannot reach it.
- Paired devices are remembered across restarts for 30 days.

A stricter sandbox:

- macOS: nothing is allowed unless the rules name it. The app launcher, background jobs, the keychain and the clipboard are out of reach.
- macOS: local services that were already listening when a run began (a database, a proxy) can no longer be reached from inside it. Checks can still start a server of their own and talk to it.
- Test-runner caches (`node_modules/.vite` and the like) are written in the copy. Nothing can be written into the real project's installed dependencies any more.
- Code in the sandbox cannot create a link in the copy that points out of it, committed links that do are left out, and an attempt that leaves one is thrown away. The agent's own file tools would have followed such a link.
- ladder refuses to run while `~/.ladder` sits inside a git repository, because the agent would then treat that whole repository as the project.
- Only the package managers' own caches are readable, not the cache folders as a whole.
- `"sandbox": "relaxed"` in the config brings the older rules back for a project whose checks need them.

Also:

- `ladder login` no longer depends on OpenRouter repeating a value back to it.
- `pnpm install` works on current pnpm.
- Added SECURITY.md and a Privacy section.

Security fixes from an audit of the whole project:

- The API key is now handed to the agent in a private file instead of its environment, where model-written code running in the sandbox could have read it.
- Your personal `~/.claude/CLAUDE.md` is no longer included in what the agent sends to models.
- `ladder pr` no longer runs the project's git hooks on a change nobody has reviewed, and no longer passes the API key to git.
- macOS sandbox: code inside can no longer ask the system to open files with apps, script other apps or register background jobs.
- Linux sandbox: its own process list, and no access to `/run` (desktop bus, Docker and ssh-agent sockets), `/mnt` or `/media` (under WSL, the Windows disk).
- Fixed: a change applied while a follow-up was running could be deleted, leaving it impossible to undo.
- Fixed: `ladder clean` could delete the working copy of a task in progress.
- Closing the terminal now stops the agent instead of leaving it running unwatched.
- `~/.ladder` is readable only by you.

## 0.4.0

- Linux support: model-written code is confined with bubblewrap, under the same rules as on macOS.
- Windows: runs inside WSL; outside WSL the panel explains how to switch.
- One plugin file for every system again.

## 0.3.0

- Model list: `ladder models` and the panel show each model as free or priced, ready or why not, with free requests, OpenRouter credit and budget left today.
- The panel says what Send will do before you press it, and offers one-click fixes when no model can run.
- A project's checks are tried in the background at setup, so a project that cannot pass in the sandbox is known before a task is sent.
- Free built-in models are picked up automatically; each tier tries its best two first and the rest stand by.
- Paid models are skipped at once when the OpenRouter account has no credit.
- Fixed: checks that call `git` failed inside the sandbox.
- Fixed: two runs started together could each spend the whole day's budget.
- Clear message on Node.js older than 22. The plugin is packaged for macOS only.
- A failed Apply, Undo or Pull request now says so on the result itself. Other problems show above the message box, where they can be seen.
- Stop works for the whole of a run, including while it is starting and after another action has failed.
- Buttons show when they are working and cannot be pressed twice.
- Discard can be undone for a week, from the panel or with `ladder restore`.
- Plans and answers are formatted: headings, lists and code blocks.
- The model at work is highlighted, and updates no longer lose keyboard focus or selected text.
- Screen readers hear each stage of a run rather than every update.
- The pull request confirmation says when existing tests or the checks were edited.

## 0.2.0

- Custom endpoints: any OpenAI-compatible server (Ollama, vLLM, lent compute) can be a rung on the ladder.
- `ladder plan`: see how a task would be done before any work starts.
- `ladder undo`: take an applied result back out.
- `ladder pr`: push a result on a new branch and open a pull request, without touching the working folder.
- `ladder login` / `logout`: connect an OpenRouter account in the browser instead of copying a key.
- Editor panel: Plan mode, "@ file", Undo, Pull request, Connect OpenRouter, and an offer to install OpenCode when it is missing.
- The extension now carries the engine, so installing the extension is the whole install.
- Licensed under Apache 2.0.

## 0.1.0

- First version: cheapest-first routing verified by the project's own checks, sandboxed runs, budgets, conversations, and the editor panel.
