import { describe, expect, test, vi } from "vitest";
import { chatOpsRunRegistry } from "./chatops-run-registry";

const SLACK_THREAD = {
  provider: "slack",
  channelId: "C123",
  threadId: "1700000000.0001",
} as const;

describe("chatOpsRunRegistry", () => {
  test("cancelThread aborts every run registered for the thread", () => {
    const a = chatOpsRunRegistry.register(SLACK_THREAD);
    const b = chatOpsRunRegistry.register(SLACK_THREAD);

    expect(a.signal.aborted).toBe(false);
    expect(b.signal.aborted).toBe(false);

    const aborted = chatOpsRunRegistry.cancelThread(SLACK_THREAD);

    expect(aborted).toBe(2);
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(true);

    a.unregister();
    b.unregister();
  });

  test("cancelThread only touches the matching thread", () => {
    const target = chatOpsRunRegistry.register(SLACK_THREAD);
    const other = chatOpsRunRegistry.register({
      ...SLACK_THREAD,
      threadId: "1700000000.9999",
    });

    chatOpsRunRegistry.cancelThread(SLACK_THREAD);

    expect(target.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);

    target.unregister();
    other.unregister();
  });

  test("the same thread key across providers is isolated", () => {
    const slack = chatOpsRunRegistry.register(SLACK_THREAD);
    const teams = chatOpsRunRegistry.register({
      ...SLACK_THREAD,
      provider: "ms-teams",
    });

    chatOpsRunRegistry.cancelThread(SLACK_THREAD);

    expect(slack.signal.aborted).toBe(true);
    expect(teams.signal.aborted).toBe(false);

    slack.unregister();
    teams.unregister();
  });

  test("an unregistered run is no longer cancellable", () => {
    const run = chatOpsRunRegistry.register(SLACK_THREAD);
    run.unregister();

    expect(chatOpsRunRegistry.cancelThread(SLACK_THREAD)).toBe(0);
    expect(run.signal.aborted).toBe(false);
  });

  test("cancelThread with no runs registered is a no-op", () => {
    expect(
      chatOpsRunRegistry.cancelThread({
        provider: "slack",
        channelId: "C-empty",
        threadId: "never-ran",
      }),
    ).toBe(0);
  });

  test("cancelThread does not double-count an already-aborted run", () => {
    const run = chatOpsRunRegistry.register(SLACK_THREAD);

    expect(chatOpsRunRegistry.cancelThread(SLACK_THREAD)).toBe(1);
    // A second mute of the same thread finds the run already aborted.
    expect(chatOpsRunRegistry.cancelThread(SLACK_THREAD)).toBe(0);

    run.unregister();
  });
});

describe("chatOpsRunRegistry supersede", () => {
  const TG_THREAD = {
    provider: "telegram",
    channelId: "1399696",
    threadId: "1399696",
  } as const;

  test("a newer same-sender run aborts the older one", () => {
    const older = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "u1", sequence: 100 },
    });
    const newer = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "u1", sequence: 101 },
    });

    expect(older.signal.aborted).toBe(true);
    expect(newer.signal.aborted).toBe(false);

    older.unregister();
    newer.unregister();
  });

  test("a stale run registering after a newer one is aborted immediately", () => {
    // Concurrent dispatch can invert registration order; the sequence decides.
    const newer = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "u1", sequence: 101 },
    });
    const stale = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "u1", sequence: 100 },
    });

    expect(newer.signal.aborted).toBe(false);
    expect(stale.signal.aborted).toBe(true);

    newer.unregister();
    stale.unregister();
  });

  test("does not touch other senders' runs in the same thread", () => {
    const alice = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "alice", sequence: 100 },
    });
    const bob = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "bob", sequence: 101 },
    });

    expect(alice.signal.aborted).toBe(false);
    expect(bob.signal.aborted).toBe(false);

    alice.unregister();
    bob.unregister();
  });

  test("runs registered without supersede are never superseded", () => {
    const plain = chatOpsRunRegistry.register(TG_THREAD);
    const followUp = chatOpsRunRegistry.register(TG_THREAD, {
      supersede: { senderId: "u1", sequence: 101 },
    });

    expect(plain.signal.aborted).toBe(false);
    expect(followUp.signal.aborted).toBe(false);

    plain.unregister();
    followUp.unregister();
  });
});

describe("chatOpsRunRegistry superseded runs", () => {
  const THREAD = {
    provider: "slack",
    channelId: "C_BURST",
    threadId: "1796310000.000100",
  } as const;
  const supersede = (sequence: number) => ({
    supersede: { senderId: "u1", sequence },
  });

  test("the newer run learns the tools the older run started, across a chain", async () => {
    const first = chatOpsRunRegistry.register(THREAD, supersede(1));
    first.recordToolCall("steer_agent_run");
    const second = chatOpsRunRegistry.register(THREAD, supersede(2));
    second.recordToolCall("create_task");
    second.recordToolCall("create_task");
    const third = chatOpsRunRegistry.register(THREAD, supersede(3));

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(third.signal.aborted).toBe(false);
    expect(third.supersededRuns.flatMap((run) => run.toolNames).sort()).toEqual(
      ["create_task", "steer_agent_run"],
    );

    first.unregister();
    second.unregister();
    third.unregister();
  });

  test("a superseded run reports settled only once it unregisters", async () => {
    const older = chatOpsRunRegistry.register(THREAD, supersede(1));
    const newer = chatOpsRunRegistry.register(THREAD, supersede(2));
    let settled = false;
    void Promise.all(newer.supersededRuns.map((run) => run.settled)).then(
      () => {
        settled = true;
      },
    );

    await Promise.resolve();
    expect(settled).toBe(false);
    older.unregister();
    await vi.waitFor(() => expect(settled).toBe(true));

    newer.unregister();
  });

  test("a stale message delivered after a newer run was superseded is aborted", () => {
    const stale101 = chatOpsRunRegistry.register(THREAD, supersede(101));
    const run102 = chatOpsRunRegistry.register(THREAD, supersede(102));
    // 102 finished; 101 is still winding down when message 100 arrives late.
    run102.unregister();
    const late100 = chatOpsRunRegistry.register(THREAD, supersede(100));

    expect(late100.signal.aborted).toBe(true);

    stale101.unregister();
    late100.unregister();
  });

  test("a run that superseded nothing has no superseded runs", () => {
    const run = chatOpsRunRegistry.register(THREAD, supersede(1));
    expect(run.supersededRuns).toEqual([]);
    run.unregister();
  });
});
