# Ladder AI

A coding agent for your editor that tries free and low-cost open models first, proves the result against your project's own tests, and changes nothing until you approve.

## How it works

1. You describe a change in the Ladder panel.
2. Ladder copies your project to an isolated folder and gives the task to the cheapest model on its list.
3. It runs your project's own checks (tests, typecheck) on that copy.
4. If they fail, it shows the model the failure once, then moves up to a stronger model.
5. When a model passes, you see the files it changed, side by side with yours. Nothing has been written to your project yet.
6. You choose: **Apply**, **Pull request**, or **Discard**.

## What you can do

- **Change**: propose an edit, tested before you see it.
- **Plan**: see how it would approach a task, correct it, then tell it to go ahead.
- **Ask**: questions about your code. Read-only.
- **Follow up**: each panel is a conversation, so "now also handle the empty case" builds on the last change.
- **@ file**: add the file you have open, and any selected lines, to your message.
- **Undo**: take an applied change back out.

## Requirements

- macOS, or Linux with bubblewrap installed. On Windows, open your project in WSL ("Reopen Folder in WSL").
- Node.js 22 or newer.
- [OpenCode](https://opencode.ai), the open-source agent Ladder drives. The panel offers to install it.
- A project that is a git repository and has a test or typecheck command.
- For the Pull request button only: the GitHub command-line tool (`gh`), signed in.

In a window with several folders, Ladder works on the folder of the file you are looking at, and keeps a separate conversation for each.

No account is needed to start: OpenCode's built-in free models work without a key. **Connect OpenRouter** in the panel adds more free models and the paid ones; you sign in on OpenRouter's site and the key stays on your computer.

## Safety

- Model-written code runs in an operating-system sandbox: no internet, no writing outside the working copy, no reading the rest of your home folder.
- `.env` files and other secrets are withheld from the copy the model sees.
- Free models may log or train on what they are sent, so they are **off** for a project unless you allow them when you set it up.
- A daily and a per-task spending limit stop a run before it goes over.
- Ladder warns you when a passing change edited existing tests or the check commands themselves.

## Your own models

Ladder can use any server that speaks the OpenAI API, such as Ollama or vLLM on your own machine. Add it under `endpoints` in `~/.ladder/config.json` and list its models in a tier of the ladder.

## Settings

- `ladder.cliPath`: leave empty to use the engine that ships with the extension.

## Privacy

Ladder sends nothing to its authors. Your code goes only to the model providers on your ladder: OpenRouter under your own account, OpenCode's own service for the built-in models that need no account, and any endpoint you add yourself. Free models may log what they are sent or train on it, which is why they are off for a project until you allow them.

## Licence

Apache 2.0.
