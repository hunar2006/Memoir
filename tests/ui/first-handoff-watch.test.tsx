import { afterEach, describe, expect, it, vi } from "vitest";
import {
  POLL_MS,
  watchFirstHandoff,
  type FirstHandoffView,
} from "../../ask/first-handoff";
import { SAVE_PROMPT } from "../../src/ui/first-handoff";

afterEach(() => {
  vi.useRealTimers();
});

describe("watching for the first handoff", () => {
  const guide: FirstHandoffView = {
    handoff: null,
    dismissed: false,
    steps: [{ lead: "1. In Codex, say:", prompt: SAVE_PROMPT }],
  };
  const arrived = { ...guide, handoff: { project: "orchard" } };

  function fakeApi(...replies: FirstHandoffView[]) {
    const signals: AbortSignal[] = [];
    const api = vi.fn(
      (_path: string, _body?: unknown, signal?: AbortSignal) => {
        signals.push(signal!);
        return Promise.resolve(replies.shift() ?? guide);
      },
    );
    return { api: api as never, calls: api, signals };
  }

  it("shows the guide, checks again, and reports the arrival once", async () => {
    vi.useFakeTimers();
    const { api, calls } = fakeApi(guide, guide, arrived);
    const show = vi.fn();
    const arrive = vi.fn();
    watchFirstHandoff(api, show, arrive);
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledWith(guide);
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(arrive).toHaveBeenCalledWith("orchard");
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("reports a handoff saved before the guide first showed, so Home loads it", async () => {
    vi.useFakeTimers();
    const { api, calls } = fakeApi(arrived);
    const show = vi.fn();
    const arrive = vi.fn();
    watchFirstHandoff(api, show, arrive);
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();
    expect(arrive).toHaveBeenCalledWith("orchard");
  });

  it("waits for plugin contact when no app is ready yet", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi({ ...guide, steps: [] }, guide, arrived);
    const show = vi.fn();
    const arrive = vi.fn();
    watchFirstHandoff(api, show, arrive);
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(show).toHaveBeenCalledWith(guide);
    expect(arrive).toHaveBeenCalledWith("orchard");
  });

  it.each([["the guide was dismissed", { ...guide, dismissed: true }]])(
    "shows nothing and stops when %s",
    async (_name, reply) => {
      vi.useFakeTimers();
      const { api, calls } = fakeApi(reply);
      const show = vi.fn();
      const arrive = vi.fn();
      watchFirstHandoff(api, show, arrive);
      await vi.advanceTimersByTimeAsync(POLL_MS * 5);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(show).not.toHaveBeenCalled();
      expect(arrive).not.toHaveBeenCalled();
    },
  );

  it("aborts the pending check and schedules no more once stopped", async () => {
    vi.useFakeTimers();
    let release!: (view: FirstHandoffView) => void;
    const signals: AbortSignal[] = [];
    const api = vi.fn((_p: string, _b?: unknown, signal?: AbortSignal) => {
      signals.push(signal!);
      return new Promise<FirstHandoffView>((resolve) => (release = resolve));
    });
    const show = vi.fn();
    const stop = watchFirstHandoff(api as never, show, vi.fn());
    stop();
    expect(signals[0].aborted).toBe(true);
    release(guide);
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(show).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(1);
  });
});
