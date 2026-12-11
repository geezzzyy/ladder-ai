# Changelog

## 0.6.0

- The engine inside the plugin is Ladder AI 0.6.0: projects started from nothing, save points and versions, pictures, the rebuilt web app, and download of a project as a zip file. See the main changelog for the full list.
- Answers show tables as tables.

## 0.5.0

- Fixed: a change that passed could be shown as "Discarded" if the panel refreshed at the wrong moment.
- Fixed: setting up a second folder with the same name as one already set up no longer dead-ends.
- Fixed: "View changes" on a renamed file.
- Connect OpenRouter keeps its error on screen, and a second press offers to start again instead of doing nothing.
- A message sent while the previous run is still closing is handed back to the box instead of being lost.
- Messages from the panel are checked before anything acts on them.
- Buttons keep an outline in high-contrast themes.
- The engine inside the plugin now includes `ladder serve`, the web app.
- A stricter sandbox for model-written code; see the engine's changelog.
- In a window with several folders, Ladder works on the folder of the file you are looking at, with a conversation for each.
- The shortcut on Windows and Linux is now Ctrl+Alt+Shift+L (Ctrl+Alt+L locks the screen on some Linux desktops).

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
