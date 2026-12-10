import { describe, expect, it } from "vitest";
import { RunSlot } from "./runslot";

/** A run that ends when told to, and records whether it was asked to stop. */
function fakeRun(): { handle: { stop: () => void; done: Promise<void> }; stops: () => number; end: () => void } {
  let end = (): void => undefined;
  let stops = 0;
  const done = new Promise<void>((resolve) => { end = resolve; });
  return { handle: { stop: () => { stops++; end(); }, done }, stops: () => stops, end: () => end() };
}

describe("RunSlot", () => {
  it("is busy until the run ends, and stops it on request", async () => {
    const slot = new RunSlot();
    const run = fakeRun();
    const ended = slot.run(async () => run.handle);
    await Promise.resolve();
    expect(slot.busy).toBe(true);
    slot.stop();
    expect(await ended).toEqual({ stopped: true });
    expect(run.stops()).toBe(1);
    expect(slot.busy).toBe(false);
  });

  it("honours Stop pressed before the process exists", async () => {
    const slot = new RunSlot();
    const run = fakeRun();
    let started = (): void => undefined;
    const ended = slot.run(() => new Promise((resolve) => { started = () => resolve(run.handle); }));
    slot.stop();
    started();
    expect(await ended).toEqual({ stopped: true });
    expect(run.stops()).toBe(1);
  });

  it("lets a run give up before starting", async () => {
    const slot = new RunSlot();
    const ended = slot.run(async (stopRequested) => { await Promise.resolve(); return stopRequested() ? undefined : fakeRun().handle; });
    slot.stop();
    expect(await ended).toEqual({ stopped: true });
    expect(slot.busy).toBe(false);
  });

  it("refuses a second run without disturbing the first", async () => {
    const slot = new RunSlot();
    const run = fakeRun();
    const ended = slot.run(async () => run.handle);
    await expect(slot.run(async () => fakeRun().handle)).rejects.toThrow(/already in progress/);
    expect(slot.busy).toBe(true);
    run.end();
    expect(await ended).toEqual({ stopped: false });
  });

  it("is free again after a run that fails to start", async () => {
    const slot = new RunSlot();
    await expect(slot.run(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(slot.busy).toBe(false);
  });
});
