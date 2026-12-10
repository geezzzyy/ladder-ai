import type { RunHandle } from "./bridge";

/**
 * Holds the one run that may be going at a time. Only the run itself can
 * empty the slot, so a problem elsewhere in the panel (a patch that will not
 * apply, say) can never leave a run going that Stop no longer reaches.
 */
export class RunSlot {
  private active: { handle?: RunHandle; stopRequested: boolean } | undefined;

  get busy(): boolean {
    return this.active !== undefined;
  }

  /**
   * Starts a run and waits for it to end. Starting takes a moment, during
   * which there is no process to stop yet: `start` is given a function that
   * says whether Stop has been pressed, and returns nothing if it gave up.
   */
  async run(start: (stopRequested: () => boolean) => Promise<RunHandle | undefined>): Promise<{ stopped: boolean }> {
    if (this.active) throw new Error("a run is already in progress");
    const slot: { handle?: RunHandle; stopRequested: boolean } = { stopRequested: false };
    this.active = slot;
    try {
      const handle = await start(() => slot.stopRequested);
      if (handle) {
        slot.handle = handle;
        if (slot.stopRequested) handle.stop(); // Pressed while it was starting.
        await handle.done;
      }
      return { stopped: slot.stopRequested };
    } finally {
      this.active = undefined;
    }
  }

  stop(): void {
    if (!this.active) return;
    this.active.stopRequested = true;
    this.active.handle?.stop();
  }
}
