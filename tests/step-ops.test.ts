import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

// Mock getDb to return an in-memory SQLite DB
let testDb: DatabaseSync;

vi.mock("../src/db.js", () => ({
  getDb: () => testDb,
  getDbPath: () => ":memory:",
}));

const { emitEventMock } = vi.hoisted(() => ({
  emitEventMock: vi.fn(),
}));

// Mock events (writes to filesystem)
vi.mock("../src/installer/events.js", () => ({
  emitEvent: emitEventMock,
}));

// Mock agent-cron (filesystem + gateway calls)
vi.mock("../src/installer/agent-cron.js", () => ({
  teardownWorkflowCronsIfIdle: async () => {},
}));

import { claimStep, completeStep, failStep } from "../src/installer/step-ops.js";

beforeEach(() => {
  emitEventMock.mockClear();
});

function initDb() {
  testDb = new DatabaseSync(":memory:");
  testDb.exec("PRAGMA foreign_keys=ON");
  testDb.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      context TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      notify_url TEXT
    );
    CREATE TABLE steps (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      step_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      input_template TEXT NOT NULL,
      expects TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting',
      output TEXT,
      retry_count INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 2,
      type TEXT NOT NULL DEFAULT 'single',
      loop_config TEXT,
      current_story_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE stories (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      story_index INTEGER NOT NULL,
      story_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      acceptance_criteria TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      output TEXT,
      retry_count INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 2,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function insertRun(id: string, workflowId = "wf-1", context: Record<string, string> = {}) {
  const now = new Date().toISOString();
  testDb.prepare(
    "INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)"
  ).run(id, workflowId, "test task", JSON.stringify(context), now, now);
}

function insertStep(opts: {
  id: string;
  runId: string;
  stepId?: string;
  agentId?: string;
  stepIndex?: number;
  inputTemplate?: string;
  status?: string;
  retryCount?: number;
  maxRetries?: number;
  type?: string;
}) {
  const now = new Date().toISOString();
  testDb.prepare(
    `INSERT INTO steps (id, run_id, step_id, agent_id, step_index, input_template, expects, status, retry_count, max_retries, type, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`
  ).run(
    opts.id,
    opts.runId,
    opts.stepId ?? "step-1",
    opts.agentId ?? "test-agent",
    opts.stepIndex ?? 0,
    opts.inputTemplate ?? "Do the thing: {{task}}",
    opts.status ?? "pending",
    opts.retryCount ?? 0,
    opts.maxRetries ?? 2,
    opts.type ?? "single",
    now,
    now,
  );
}

describe("claimStep", () => {
  beforeEach(() => initDb());

  it("returns found=false when no pending steps exist", () => {
    insertRun("run-1");
    const result = claimStep("test-agent");
    expect(result.found).toBe(false);
  });

  it("claims a pending step and resolves template variables", () => {
    insertRun("run-1", "wf-1", { task: "build feature X" });
    insertStep({ id: "s1", runId: "run-1", status: "pending" });

    const result = claimStep("test-agent");
    expect(result.found).toBe(true);
    expect(result.stepId).toBe("s1");
    expect(result.runId).toBe("run-1");
    expect(result.resolvedInput).toContain("build feature X");

    // Step should now be running
    const step = testDb.prepare("SELECT status FROM steps WHERE id = 's1'").get() as any;
    expect(step.status).toBe("running");
  });

  it("does not claim steps for a different agent", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", agentId: "other-agent", status: "pending" });

    const result = claimStep("test-agent");
    expect(result.found).toBe(false);
  });
});

describe("completeStep", () => {
  beforeEach(() => initDb());

  it("marks step as done and merges KEY: value output into run context", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", status: "running" });

    const output = "STATUS: done\nCHANGES: added tests\nTESTS: 5 passing";
    const result = completeStep("s1", output);

    const step = testDb.prepare("SELECT status, output FROM steps WHERE id = 's1'").get() as any;
    expect(step.status).toBe("done");
    expect(step.output).toBe(output);

    const run = testDb.prepare("SELECT context FROM runs WHERE id = 'run-1'").get() as any;
    const ctx = JSON.parse(run.context);
    expect(ctx.status).toBe("done");
    expect(ctx.changes).toBe("added tests");
  });

  it("advances pipeline to next waiting step after completion", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", stepId: "plan", stepIndex: 0, status: "running" });
    insertStep({ id: "s2", runId: "run-1", stepId: "dev", stepIndex: 1, status: "waiting" });

    const result = completeStep("s1", "STATUS: done");
    expect(result.advanced).toBe(true);
    expect(result.runCompleted).toBe(false);

    const s2 = testDb.prepare("SELECT status FROM steps WHERE id = 's2'").get() as any;
    expect(s2.status).toBe("pending");
  });

  it("completes the run when no more waiting steps", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", status: "running" });

    const result = completeStep("s1", "STATUS: done");
    expect(result.runCompleted).toBe(true);

    const run = testDb.prepare("SELECT status FROM runs WHERE id = 'run-1'").get() as any;
    expect(run.status).toBe("completed");
  });
});

describe("failStep", () => {
  beforeEach(() => initDb());

  it("retries a step when retry count is below max", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", status: "running", retryCount: 0, maxRetries: 2 });

    const result = failStep("s1", "something broke");
    expect(result.retrying).toBe(true);
    expect(result.runFailed).toBe(false);

    const step = testDb.prepare("SELECT status, retry_count FROM steps WHERE id = 's1'").get() as any;
    expect(step.status).toBe("pending");
    expect(step.retry_count).toBe(1);
  });

  it("fails the run when retries are exhausted and emits escalation", () => {
    insertRun("run-1", "wf-1");
    insertStep({ id: "s1", runId: "run-1", stepId: "implement", status: "running", retryCount: 2, maxRetries: 2 });

    const result = failStep("s1", "still broken");
    expect(result.retrying).toBe(false);
    expect(result.runFailed).toBe(true);

    const step = testDb.prepare("SELECT status FROM steps WHERE id = 's1'").get() as any;
    expect(step.status).toBe("failed");

    const run = testDb.prepare("SELECT status FROM runs WHERE id = 'run-1'").get() as any;
    expect(run.status).toBe("failed");

    const escalation = emitEventMock.mock.calls
      .map((c) => c[0])
      .find((evt) => evt?.event === "run.escalated");

    expect(escalation).toBeTruthy();
    expect(escalation.runId).toBe("run-1");
    expect(escalation.workflowId).toBe("wf-1");
    expect(escalation.stepId).toBe("implement");
    expect(String(escalation.detail)).toContain("last_error=still broken");
  });
});

// ── S2: Abandoned loop step tests ───────────────────────────────────

function insertStory(opts: {
  id: string;
  runId: string;
  storyIndex?: number;
  storyId?: string;
  title?: string;
  status?: string;
  retryCount?: number;
  maxRetries?: number;
}) {
  const now = new Date().toISOString();
  testDb.prepare(
    `INSERT INTO stories (id, run_id, story_index, story_id, title, description, acceptance_criteria, status, retry_count, max_retries, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', '[]', ?, ?, ?, ?, ?)`
  ).run(
    opts.id,
    opts.runId,
    opts.storyIndex ?? 0,
    opts.storyId ?? `story-${opts.id}`,
    opts.title ?? "Test story",
    opts.status ?? "pending",
    opts.retryCount ?? 0,
    opts.maxRetries ?? 2,
    now,
    now,
  );
}

function setUpdatedAtPast(table: string, id: string, minutesAgo: number) {
  const past = new Date(Date.now() - minutesAgo * 60 * 1000).toISOString();
  testDb.prepare(`UPDATE ${table} SET updated_at = ? WHERE id = ?`).run(past, id);
}

describe("cleanupAbandonedSteps — loop step with stories", () => {
  beforeEach(() => initDb());

  it("resets abandoned running loop step to pending via claimStep cleanup", () => {
    insertRun("run-1");
    insertStep({
      id: "s1",
      runId: "run-1",
      status: "running",
      type: "loop",
      retryCount: 0,
      maxRetries: 2,
    });
    insertStory({ id: "st1", runId: "run-1", storyIndex: 0, status: "running" });
    insertStory({ id: "st2", runId: "run-1", storyIndex: 1, status: "pending" });

    // Set updated_at to >15 min ago to trigger abandonment
    setUpdatedAtPast("steps", "s1", 20);
    setUpdatedAtPast("stories", "st1", 20);

    // claimStep triggers cleanupAbandonedSteps internally
    const result = claimStep("test-agent");

    // Step should have been reset to pending (retry 1) and then claimed
    const step = testDb.prepare("SELECT status, retry_count FROM steps WHERE id = 's1'").get() as any;
    // It's either pending (reset but not claimed because it's a loop step needing story logic)
    // or running (re-claimed). Either way retry_count should be 1.
    expect(step.retry_count).toBe(1);

    // The running story should also be reset to pending
    const story = testDb.prepare("SELECT status, retry_count FROM stories WHERE id = 'st1'").get() as any;
    expect(story.status).toBe("pending");
    expect(story.retry_count).toBe(1);
  });

  it("does not mark freshly updated sqlite datetime strings as abandoned", () => {
    insertRun("run-1");
    insertStep({
      id: "s1",
      runId: "run-1",
      status: "running",
      type: "loop",
      retryCount: 0,
      maxRetries: 2,
    });
    insertStory({ id: "st1", runId: "run-1", storyIndex: 0, status: "running" });

    // Simulate sqlite datetime('now') format (space separator, no timezone)
    testDb.prepare("UPDATE steps SET updated_at = datetime('now') WHERE id = 's1'").run();
    testDb.prepare("UPDATE stories SET updated_at = datetime('now') WHERE id = 'st1'").run();

    claimStep("test-agent");

    const step = testDb.prepare("SELECT status, retry_count FROM steps WHERE id = 's1'").get() as any;
    const story = testDb.prepare("SELECT status, retry_count FROM stories WHERE id = 'st1'").get() as any;

    expect(step.status).toBe("running");
    expect(step.retry_count).toBe(0);
    expect(story.status).toBe("running");
    expect(story.retry_count).toBe(0);
  });

  it("resets running stories that are abandoned", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", status: "running", type: "loop" });
    insertStory({ id: "st1", runId: "run-1", storyIndex: 0, status: "done" });
    insertStory({ id: "st2", runId: "run-1", storyIndex: 1, status: "running" });
    insertStory({ id: "st3", runId: "run-1", storyIndex: 2, status: "pending" });

    // Only story st2 is abandoned
    setUpdatedAtPast("stories", "st2", 20);
    // Step also abandoned
    setUpdatedAtPast("steps", "s1", 20);

    claimStep("test-agent");

    const st2 = testDb.prepare("SELECT status, retry_count FROM stories WHERE id = 'st2'").get() as any;
    expect(st2.status).toBe("pending");
    expect(st2.retry_count).toBe(1);

    // st1 (done) should be unaffected
    const st1 = testDb.prepare("SELECT status FROM stories WHERE id = 'st1'").get() as any;
    expect(st1.status).toBe("done");

    // st3 (pending) should be unaffected
    const st3 = testDb.prepare("SELECT status FROM stories WHERE id = 'st3'").get() as any;
    expect(st3.status).toBe("pending");
  });

  it("fails step, stories, and run when retry count exhausted on abandonment", () => {
    insertRun("run-1");
    insertStep({
      id: "s1",
      runId: "run-1",
      status: "running",
      type: "loop",
      retryCount: 1,
      maxRetries: 2,
    });
    insertStory({ id: "st1", runId: "run-1", storyIndex: 0, status: "done" });
    insertStory({ id: "st2", runId: "run-1", storyIndex: 1, status: "running", retryCount: 1, maxRetries: 2 });

    setUpdatedAtPast("steps", "s1", 20);
    setUpdatedAtPast("stories", "st2", 20);

    claimStep("test-agent");

    // Step should be failed (retry 1 + 1 = 2 >= max_retries 2)
    const step = testDb.prepare("SELECT status, retry_count FROM steps WHERE id = 's1'").get() as any;
    expect(step.status).toBe("failed");
    expect(step.retry_count).toBe(2);

    // Run should be failed
    const run = testDb.prepare("SELECT status FROM runs WHERE id = 'run-1'").get() as any;
    expect(run.status).toBe("failed");

    // Story st2 should also be failed
    const st2 = testDb.prepare("SELECT status FROM stories WHERE id = 'st2'").get() as any;
    expect(st2.status).toBe("failed");
  });

  it("reproduces the exact bug: loop step with stories, agent ends without complete/fail", () => {
    // Simulate: planner created stories, developer step claimed story, agent session ended
    insertRun("run-1", "wf-1", { task: "build feature" });
    insertStep({
      id: "s1",
      runId: "run-1",
      stepId: "implement",
      agentId: "feature-dev/developer",
      status: "running",
      type: "loop",
      retryCount: 0,
      maxRetries: 2,
    });

    // 3 stories: first done, second running (abandoned), third pending
    insertStory({ id: "st1", runId: "run-1", storyIndex: 0, status: "done" });
    insertStory({ id: "st2", runId: "run-1", storyIndex: 1, status: "running" });
    insertStory({ id: "st3", runId: "run-1", storyIndex: 2, status: "pending" });

    // Agent ended 20 minutes ago without calling complete/fail
    setUpdatedAtPast("steps", "s1", 20);
    setUpdatedAtPast("stories", "st2", 20);

    // Next heartbeat triggers claimStep which runs cleanup
    const result = claimStep("feature-dev/developer");

    // After cleanup: step reset to pending (retry 1), st2 reset to pending (retry 1)
    // Then claimStep should find and re-claim it
    // The step should be running again with the next pending story (st2, now reset)
    expect(result.found).toBe(true);
    expect(result.runId).toBe("run-1");

    // Run should still be running (not failed)
    const run = testDb.prepare("SELECT status FROM runs WHERE id = 'run-1'").get() as any;
    expect(run.status).toBe("running");
  });
});
