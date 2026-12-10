import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { callJson, CliMissingError, resolveShellPath, startProcess, startRunProcess, type Cli, type RunHandle } from "./bridge";
import { RunSlot } from "./runslot";
import { initialState, isActive, modelLabel, phaseFor, reconcile, reduce, settleRun, startRun, usd, without, type Mode, type ResultAction, type RunView, type SavedResult, type Status, type ViewState } from "./state";

const EMPTY_SCHEME = "ladder-empty";

type Intent =
  | { type: "ready" }
  | { type: "run"; task: string; mode: Mode; failingOk: boolean; startTier: string }
  | { type: "undo"; runId: string }
  | { type: "pr"; runId: string }
  | { type: "openUrl"; url: string }
  | { type: "login" }
  | { type: "installOpencode" }
  | { type: "mention" }
  | { type: "checkProject" }
  | { type: "allowFree" }
  | { type: "newConversation" }
  | { type: "stop" }
  | { type: "refresh" }
  | { type: "register"; allowFree: boolean }
  | { type: "view"; runId: string; file?: string }
  | { type: "apply"; runId: string }
  | { type: "discard"; runId: string }
  | { type: "restore"; runId: string }
  | { type: "dismissProblem" }
  | { type: "openSettings" };

const MODES: readonly string[] = ["ask", "plan", "change"];
const str = (v: unknown): v is string => typeof v === "string";

/**
 * Checks a message from the panel before anything acts on it. The panel is
 * a web page showing model-written text; if it were ever subverted, an
 * unchecked "mode" would be run as a ladder command of the attacker's choice.
 */
export function validIntent(m: unknown, tiers: readonly string[]): Intent | undefined {
  if (typeof m !== "object" || m === null) return undefined;
  const v = m as Record<string, unknown>;
  switch (v.type) {
    case "ready": case "login": case "installOpencode": case "mention": case "checkProject": case "allowFree":
    case "newConversation": case "stop": case "refresh": case "dismissProblem": case "openSettings":
      return { type: v.type };
    case "run":
      if (!str(v.task) || !str(v.mode) || !MODES.includes(v.mode)) return undefined;
      return { type: "run", task: v.task, mode: v.mode as Mode, failingOk: v.failingOk === true, startTier: str(v.startTier) && tiers.includes(v.startTier) ? v.startTier : "" };
    case "undo": case "pr": case "apply": case "discard": case "restore":
      return str(v.runId) ? { type: v.type, runId: v.runId } : undefined;
    case "view":
      return str(v.runId) ? { type: "view", runId: v.runId, ...(str(v.file) ? { file: v.file } : {}) } : undefined;
    case "openUrl":
      return str(v.url) ? { type: "openUrl", url: v.url } : undefined;
    case "register":
      return { type: "register", allowFree: v.allowFree === true };
    default:
      return undefined;
  }
}

/** Opens a web link in the browser, and nothing that is not one. */
function openWeb(url: string): void {
  try {
    const uri = vscode.Uri.parse(url, true);
    if (uri.scheme === "https") void vscode.env.openExternal(uri);
  } catch {
    // Not a link at all: nothing to open.
  }
}

class LadderPanel implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private state: ViewState = initialState;
  private readonly runs = new RunSlot();
  private cliFound = true;
  private threadId: string;

  /** The folder Ladder is working on, when the window has several. Unset: the first. */
  private chosen: string | undefined;

  constructor(private readonly context: vscode.ExtensionContext, private readonly statusBar: vscode.StatusBarItem) {
    this.threadId = LadderPanel.newThreadId();
    this.state = { ...initialState, turns: this.loadConversation() };
  }

  private conversationKey(): string {
    return `ladder.conversation:${this.folder?.uri.fsPath ?? ""}`;
  }

  /** Each folder keeps its own conversation, so reopening the editor picks up where you left off in that project. */
  private loadConversation(): RunView[] {
    type Kept = { threadId: string; turns: RunView[] };
    // The second key is where conversations were kept before folders had one each.
    const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const kept = this.context.workspaceState.get<Kept>(this.conversationKey()) ?? (this.folder?.uri.fsPath === first ? this.context.workspaceState.get<Kept>("ladder.conversation") : undefined);
    this.threadId = kept?.threadId ?? LadderPanel.newThreadId();
    // A turn that was mid-run when the editor closed can no longer finish.
    return (kept?.turns ?? []).map((t) => (isActive(t) ? { ...t, status: "stopped" as const } : t));
  }

  /**
   * In a window with several folders, Ladder works on the one whose file you
   * are looking at. Nothing moves while a task is running or being applied.
   */
  followEditor(editor: vscode.TextEditor | undefined): void {
    if (!editor || editor.document.uri.scheme !== "file") return;
    const wf = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (!wf || wf.uri.fsPath === this.folder?.uri.fsPath) return;
    if (this.runs.busy || Object.keys(this.state.busy).length > 0 || this.state.setupCheck?.state === "running") return;
    this.chosen = wf.uri.fsPath;
    this.folderChanged();
  }

  /** Called when the folder in use may have changed: what is on screen belongs to the old one. */
  folderChanged(): void {
    const now = this.folder?.uri.fsPath;
    if (now === this.shown) return void this.refresh();
    this.shown = now;
    this.set({ turns: this.loadConversation(), setupCheck: null, busy: {}, actionErrors: {}, problem: "", status: null, phase: now === undefined ? "no-folder" : "loading" });
    void this.refresh();
  }

  private shown: string | undefined = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  private static newThreadId(): string {
    return `ide-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  }

  private persist(): void {
    void this.context.workspaceState.update(this.conversationKey(), { threadId: this.threadId, turns: this.state.turns.slice(-30) });
  }

  private get current(): RunView | undefined {
    return this.state.turns[this.state.turns.length - 1];
  }

  private patchTurn(id: string, change: (t: RunView) => RunView): void {
    this.set({ turns: this.state.turns.map((t) => (t.id === id ? change(t) : t)) });
    this.persist();
  }

  private get folder(): vscode.WorkspaceFolder | undefined {
    const all = vscode.workspace.workspaceFolders ?? [];
    return all.find((f) => f.uri.fsPath === this.chosen) ?? all[0];
  }

  /**
   * The engine ships inside the extension, so installing the extension is
   * the whole install. A path in the settings overrides it (for developing
   * ladder itself).
   */
  private get cli(): Cli {
    const custom = vscode.workspace.getConfiguration("ladder").get<string>("cliPath", "").trim();
    if (custom.length > 0) return { cmd: custom, pre: [] };
    const bundled = path.join(this.context.extensionPath, "cli", "dist", "cli.js");
    return existsSync(bundled) ? { cmd: "node", pre: [bundled] } : { cmd: "ladder", pre: [] };
  }

  private login: RunHandle | undefined;

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((raw: unknown) => {
      const m = validIntent(raw, this.state.status?.tiers ?? []);
      if (m) void this.handle(m);
    });
    view.onDidChangeVisibility(() => { if (view.visible) void this.refresh(); });
  }

  focusInput(): void {
    void vscode.commands.executeCommand("ladder.panel.focus").then(() => this.view?.webview.postMessage({ type: "focusInput" }));
  }

  connect(): void {
    void this.handle({ type: "login" });
  }

  stop(): void {
    this.runs.stop();
    this.login?.stop();
  }

  private set(change: Partial<ViewState>): void {
    this.state = { ...this.state, ...change };
    void this.view?.webview.postMessage({ type: "state", state: this.state });
    this.drawStatusBar();
  }

  private drawStatusBar(): void {
    const { status } = this.state;
    const run = this.current;
    if (run && isActive(run)) {
      const rung = run.rungs.find((r) => r.state === "working" || r.state === "checking" || r.state === "retrying");
      this.statusBar.text = `$(sync~spin) Ladder AI: ${rung ? `${rung.label} ${rung.state === "checking" ? "checking" : run.mode === "change" ? "working" : "reading"}` : "starting"}`;
      this.statusBar.tooltip = run.task;
    } else if (status) {
      const waiting = status.pending.length;
      const free = status.freeQuota ? ` · free ${status.freeQuota.limit - status.freeQuota.used}/${status.freeQuota.limit}` : "";
      this.statusBar.text = `$(layers) Ladder AI${waiting > 0 ? ` · ${waiting} to review` : ""}`;
      this.statusBar.tooltip = `Spent today: ${usd(status.spentTodayUsd)} of $${status.dayBudgetUsd.toFixed(2)}${free}\nClick to give Ladder AI a task`;
    } else {
      this.statusBar.text = "$(layers) Ladder AI";
      this.statusBar.tooltip = "Click to give Ladder AI a task";
    }
    this.statusBar.show();
  }

  /**
   * Runs the project's own checks on a clean copy, the way a task would, and
   * reports the outcome in the panel. A project whose checks cannot pass
   * here would fail every Change, so it is better known at setup.
   */
  private async checkProject(): Promise<void> {
    const folder = this.folder;
    const project = this.state.status?.project;
    if (!folder || !project || this.state.setupCheck?.state === "running") return;
    this.set({ setupCheck: { state: "running" } });
    try {
      const r = await callJson<{ type: string; passed: boolean; seconds: number; failedCommand?: string; timedOut?: boolean; output?: string }>(this.cli, ["doctor", "--json", project.name], folder.uri.fsPath, 45 * 60_000);
      this.set({ setupCheck: r.passed ? { state: "passed", seconds: r.seconds } : { state: "failed", command: r.failedCommand ?? "", output: r.output ?? "", timedOut: r.timedOut === true } });
    } catch (err) {
      this.set({ setupCheck: { state: "failed", command: "", output: err instanceof Error ? err.message : String(err), timedOut: false } });
    }
  }

  async refresh(keepProblem = false): Promise<void> {
    const folder = this.folder;
    if (!folder) { this.set({ phase: "no-folder", folderName: "", status: null }); return; }
    // Results on screen now. One that arrives while the answer is on its way must not be judged by it.
    const known = new Set(this.state.turns.flatMap((t) => (t.result ? [t.result.runId] : [])));
    try {
      const status = await callJson<Status & { type: string }>(this.cli, ["status", "--json", "--path", folder.uri.fsPath], folder.uri.fsPath);
      // Model ids are written for machines; give each a name a person would recognise.
      for (const tier of status.lineup?.tiers ?? []) for (const model of tier.models) model.label = modelLabel(model.id);
      this.cliFound = true;
      this.set({ phase: phaseFor(true, true, status), folderName: folder.name, status, problem: keepProblem ? this.state.problem : "", turns: reconcile(this.state.turns, status.pending.map((r) => r.runId), known) });
      this.persist();
    } catch (err) {
      if (err instanceof CliMissingError) {
        this.cliFound = false;
        this.set({ phase: "no-cli", folderName: folder.name, status: null, problem: "" });
      } else {
        this.set({ phase: phaseFor(true, this.cliFound, this.state.status), folderName: folder.name, problem: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private async handle(m: Intent): Promise<void> {
    const folder = this.folder;
    try {
      switch (m.type) {
        case "ready":
        case "refresh":
          this.set({});
          return await this.refresh();
        case "openSettings":
          return void (await vscode.commands.executeCommand("workbench.action.openSettings", "ladder.cliPath"));
        case "newConversation": {
          if (this.runs.busy) return;
          this.threadId = LadderPanel.newThreadId();
          this.set({ turns: [], problem: "" });
          return this.persist();
        }
        case "stop":
          return this.stop();
        case "register": {
          if (!folder) return;
          const base = path.basename(folder.uri.fsPath).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
          // Two folders can share a name ("app", "web"); the second gets a number rather than a dead end.
          for (let n = 1; ; n++) {
            try {
              await callJson(this.cli, ["add", "--json", folder.uri.fsPath, ...(n > 1 ? ["--name", `${base}-${n}`] : []), ...(m.allowFree ? ["--allow-free"] : [])], folder.uri.fsPath);
              break;
            } catch (err) {
              if (n >= 20 || !(err instanceof Error && /already registered/.test(err.message))) throw err;
            }
          }
          await this.refresh();
          // Not awaited: the checks can take minutes and the panel is usable meanwhile.
          void this.checkProject();
          return;
        }
        case "checkProject":
          return void this.checkProject();
        case "allowFree": {
          if (!folder || !this.state.status?.project) return;
          const go = await vscode.window.showWarningMessage("Allow free models on this project?", { modal: true, detail: "They cost nothing, but their providers may log or train on the code they are sent. Do not allow this for sensitive code." }, "Allow free models");
          if (go === undefined) return;
          await callJson(this.cli, ["allow-free", "--json", this.state.status.project.name], folder.uri.fsPath);
          return await this.refresh();
        }
        case "run":
          return await this.runTask(m);
        case "view": {
          const result = this.find(m.runId);
          if (result) await this.viewChanges(result, m.file);
          return;
        }
        case "apply":
          return await this.act(m.runId, "apply", async (result, cwd) => {
            await callJson(this.cli, ["apply", "--json", result.project, "--run", result.runId], cwd);
            this.markResult(m.runId, "applied");
            void vscode.window.showInformationMessage(`Ladder AI: applied ${result.files.length} file(s). They are uncommitted, so you can review and commit as usual.`);
          });
        case "undo":
          return await this.act(m.runId, "undo", async (result, cwd) => {
            await callJson(this.cli, ["undo", "--json", result.project, "--run", result.runId], cwd);
            this.markResult(m.runId, "pending");
          });
        case "pr":
          return await this.pullRequest(m.runId);
        case "discard":
          return await this.act(m.runId, "discard", async (result, cwd) => {
            await callJson(this.cli, ["discard", "--json", result.project, "--run", result.runId], cwd);
            this.markResult(m.runId, "discarded");
            // A result from an earlier conversation has no card left to hold an Undo, so it is offered here as well.
            void vscode.window.showInformationMessage("Ladder AI: discarded. Your project was not changed.", "Undo").then((pick) => {
              if (pick) void this.restore(m.runId, result);
            });
          });
        case "restore":
          return await this.restore(m.runId);
        case "dismissProblem":
          return this.set({ problem: "" });
        case "openUrl": {
          // Only web links that ladder itself reported are ever sent here; anything else is ignored.
          return openWeb(m.url);
        }
        case "login": {
          if (!folder) return void vscode.window.showInformationMessage("Ladder AI: open a project folder first, then connect OpenRouter.");
          if (this.login) {
            // The browser tab may have been closed; a second press must not do nothing for five minutes.
            const pick = await vscode.window.showInformationMessage("Ladder AI is waiting for you to finish connecting OpenRouter in your browser.", "Start again");
            if (pick === undefined || !this.login) return;
            const waiting = this.login;
            waiting.stop();
            await waiting.done;
          }
          let failure = "";
          const mine = await startProcess<{ type: string; url?: string }>(this.cli, ["login", "--json"], folder.uri.fsPath, (e) => {
            if (e.type === "login_url" && "url" in e && typeof e.url === "string") openWeb(e.url);
            if (e.type === "logged_in") void vscode.window.showInformationMessage("Ladder AI: connected to OpenRouter.");
            if (e.type === "error" && "message" in e) failure = e.message;
          }, (e) => e.type === "logged_in");
          this.login = mine;
          await mine.done;
          if (this.login !== mine) return; // Started again: the newer attempt reports for itself.
          this.login = undefined;
          // Shown after the refresh and kept through it, or it would be on screen for a blink.
          if (failure && !/interrupt|cancel/i.test(failure)) this.set({ problem: failure });
          return await this.refresh(failure !== "");
        }
        case "installOpencode": {
          // Run in a terminal the person can see, not behind their back: it installs software.
          const terminal = vscode.window.createTerminal("Install OpenCode");
          terminal.show();
          terminal.sendText("npm install -g opencode-ai");
          return;
        }
        case "mention": {
          const editor = vscode.window.activeTextEditor;
          if (!editor || !folder) return void vscode.window.showInformationMessage("Ladder AI: open a file in the editor first, then add it.");
          const rel = path.relative(folder.uri.fsPath, editor.document.uri.fsPath);
          if (rel.startsWith("..")) return void vscode.window.showInformationMessage("Ladder AI: that file is outside this project.");
          const sel = editor.selection;
          const lines = sel.isEmpty ? "" : sel.start.line === sel.end.line ? `:${sel.start.line + 1}` : `:${sel.start.line + 1}-${sel.end.line + 1}`;
          return void this.view?.webview.postMessage({ type: "insert", text: `@${rel.split(path.sep).join("/")}${lines} ` });
        }
      }
    } catch (err) {
      this.set({ problem: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Sends one message to the models and follows the run to its end. */
  private async runTask(m: Extract<Intent, { type: "run" }>): Promise<void> {
    const folder = this.folder;
    const project = this.state.status?.project;
    const task = m.task.trim();
    if (!folder || !project || task.length === 0) return;
    if (this.runs.busy) {
      // The last run is still closing down. The panel has already cleared the box, so hand the words back.
      void this.view?.webview.postMessage({ type: "insert", text: m.task });
      return;
    }
    const id = `${Date.now().toString(36)}${this.state.turns.length}`;
    this.set({ turns: [...this.state.turns, startRun(task, m.mode, id)], problem: "" });
    // Options go at the ends, where the CLI reads them, so the message text is never mistaken for one.
    const args = m.mode !== "change"
      ? [m.mode, "--json", "--thread", this.threadId, project.name, task]
      : ["run", "--json", "--thread", this.threadId, ...(m.startTier ? ["--start", m.startTier] : []), project.name, task, ...(m.failingOk ? ["--failing-ok"] : [])];
    try {
      const { stopped } = await this.runs.run(async (stopRequested) => {
        // The slow part of starting, the first time; waiting for it here lets Stop cancel before anything is spawned.
        await resolveShellPath();
        return stopRequested() ? undefined : startRunProcess(this.cli, args, folder.uri.fsPath, (e) => this.patchTurn(id, (t) => reduce(t, e)));
      });
      this.patchTurn(id, (t) => settleRun(t, stopped));
    } catch (err) {
      // It could not be started at all; the turn must say so rather than spin for ever.
      const message = err instanceof Error ? err.message : String(err);
      this.patchTurn(id, (t) => reduce(t, { type: "error", message }));
    }
    const run = this.state.turns.find((t) => t.id === id);
    if (run?.status === "passed" && run.result) {
      const result = run.result;
      const n = result.files.length;
      void vscode.window.showInformationMessage(`Ladder AI: ${modelLabel(result.model)} passed the checks (${n} file${n === 1 ? "" : "s"}, ${usd(run.spentUsd)}).`, "View changes").then((pick) => {
        if (pick) void this.viewChanges(result);
      });
    }
    await this.refresh();
  }

  /**
   * Does something with a proposed change: its buttons show that it is under
   * way, and a failure is reported on the card that was clicked. `known` is
   * for a result no longer on screen, such as one that was just discarded.
   */
  private async act(runId: string, action: ResultAction, work: (result: SavedResult, cwd: string) => Promise<void>, known?: SavedResult): Promise<void> {
    const folder = this.folder;
    const result = this.find(runId) ?? known;
    if (!folder || !result || this.state.busy[runId] !== undefined) return;
    this.set({ busy: { ...this.state.busy, [runId]: action }, actionErrors: without(this.state.actionErrors, runId) });
    let failure: string | undefined;
    try {
      await work(result, folder.uri.fsPath);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    // Refreshed even after a failure: the usual cause is that the result changed somewhere else, such as a terminal.
    await this.refresh();
    const busy = without(this.state.busy, runId);
    if (failure === undefined) this.set({ busy });
    else if (this.find(runId)) this.set({ busy, actionErrors: { ...this.state.actionErrors, [runId]: failure } });
    else this.set({ busy, problem: failure }); // The card has gone, so the panel itself has to say it.
  }

  private async restore(runId: string, known?: SavedResult): Promise<void> {
    await this.act(runId, "restore", async (result, cwd) => {
      await callJson(this.cli, ["restore", "--json", result.project, "--run", runId], cwd);
      this.markResult(runId, "pending");
    }, known);
  }

  private async pullRequest(runId: string): Promise<void> {
    const result = this.find(runId);
    if (!result || this.state.busy[runId] !== undefined) return;
    // Pushing a branch and opening a pull request is visible to other people, so it is confirmed first.
    const altered = [...result.alteredTests, ...result.alteredCheckConfig];
    const warning = altered.length > 0 ? `This change edits existing tests or the checks themselves, so passing may not mean what it should: ${altered.join(", ")}.\n\n` : "";
    const go = await vscode.window.showWarningMessage(`Push a new branch and open a pull request for "${result.task.slice(0, 80)}"?`, { modal: true, detail: `${warning}Your working folder is not touched. This needs the GitHub command (gh) to be installed and signed in.` }, "Open pull request");
    if (go === undefined) return;
    await this.act(runId, "pr", async (r, cwd) => {
      const pr = await callJson<{ type: string; url: string }>(this.cli, ["pr", "--json", r.project, "--run", r.runId], cwd, 180_000);
      const turn = this.state.turns.find((t) => t.result?.runId === runId);
      if (turn) this.patchTurn(turn.id, (t) => (t.result ? { ...t, result: { ...t.result, prUrl: pr.url } } : t));
      void vscode.window.showInformationMessage("Ladder AI: pull request opened.", "Open it").then((pick) => { if (pick) openWeb(pr.url); });
    });
  }

  private find(runId: string): SavedResult | undefined {
    return this.state.turns.find((t) => t.result?.runId === runId)?.result ?? this.state.status?.pending.find((r) => r.runId === runId);
  }

  private markResult(runId: string, resultState: RunView["resultState"]): void {
    const turn = this.state.turns.find((t) => t.result?.runId === runId);
    if (turn) this.patchTurn(turn.id, (t) => ({ ...t, resultState }));
  }

  /** Opens the editor's own side-by-side diff: the project's file on the left, the proposed version on the right. */
  private async viewChanges(result: SavedResult, onlyFile?: string): Promise<void> {
    const empty = (p: string): vscode.Uri => vscode.Uri.from({ scheme: EMPTY_SCHEME, path: `/${p}` });
    const sides = (f: SavedResult["files"][number]): [vscode.Uri, vscode.Uri] => [
      // A renamed file has nothing at its new path in the project yet, so it is shown as new.
      f.status === "added" || f.status === "renamed" ? empty(f.path) : vscode.Uri.file(path.join(result.projectPath, f.path)),
      f.status === "deleted" ? empty(f.path) : vscode.Uri.file(path.join(result.afterDir, f.path)),
    ];
    const files = onlyFile !== undefined ? result.files.filter((f) => f.path === onlyFile) : result.files;
    if (files.length === 1 && files[0]) {
      const [left, right] = sides(files[0]);
      await vscode.commands.executeCommand("vscode.diff", left, right, `${files[0].path} (Ladder AI: proposed)`, { preview: true });
      return;
    }
    const list = files.map((f) => { const [left, right] = sides(f); return [vscode.Uri.file(path.join(result.projectPath, f.path)), left, right]; });
    try {
      await vscode.commands.executeCommand("vscode.changes", `Ladder AI: ${result.task.slice(0, 60)}`, list);
    } catch {
      // Older editors lack the multi-file view; open each file's diff instead.
      for (const f of files) { const [left, right] = sides(f); await vscode.commands.executeCommand("vscode.diff", left, right, `${f.path} (Ladder AI: proposed)`, { preview: false }); }
    }
  }

  private html(webview: vscode.Webview): string {
    const media = (f: string): vscode.Uri => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", f));
    const nonce = randomBytes(16).toString("base64");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${media("panel.css").toString()}">
<title>Ladder</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${media("markdown.js").toString()}"></script>
<script nonce="${nonce}" src="${media("panel.js").toString()}"></script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = "ladder.newTask";
  statusBar.text = "$(layers) Ladder AI";
  statusBar.show();

  const panel = new LadderPanel(context, statusBar);
  context.subscriptions.push(
    statusBar,
    vscode.window.registerWebviewViewProvider("ladder.panel", panel, { webviewOptions: { retainContextWhenHidden: true } }),
    // New files have nothing on the left of a diff; this supplies that nothing.
    vscode.workspace.registerTextDocumentContentProvider(EMPTY_SCHEME, { provideTextDocumentContent: () => "" }),
    vscode.commands.registerCommand("ladder.newTask", () => panel.focusInput()),
    vscode.commands.registerCommand("ladder.stop", () => panel.stop()),
    vscode.commands.registerCommand("ladder.refresh", () => panel.refresh()),
    vscode.commands.registerCommand("ladder.connect", () => panel.connect()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => panel.folderChanged()),
    vscode.window.onDidChangeActiveTextEditor((editor) => panel.followEditor(editor)),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("ladder")) void panel.refresh(); }),
    { dispose: () => panel.stop() },
  );
  void panel.refresh();
}

export function deactivate(): void {
  // Subscriptions registered in activate() stop any running task.
}
