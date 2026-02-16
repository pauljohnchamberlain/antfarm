import { describe, it, expect, beforeEach, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

// Mock getDb to return an in-memory SQLite DB
let testDb: DatabaseSync;

vi.mock("../src/db.js", () => ({
  getDb: () => testDb,
  getDbPath: () => ":memory:",
}));

// Mock events (writes to filesystem)
vi.mock("../src/installer/events.js", () => ({
  emitEvent: () => {},
}));

// Mock agent-cron (filesystem + gateway calls)
vi.mock("../src/installer/agent-cron.js", () => ({
  teardownWorkflowCronsIfIdle: async () => {},
}));

import { claimStep, completeStep, failStep } from "../src/installer/step-ops.js";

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

  it("fails the run when retries are exhausted", () => {
    insertRun("run-1");
    insertStep({ id: "s1", runId: "run-1", status: "running", retryCount: 2, maxRetries: 2 });

    const result = failStep("s1", "still broken");
    expect(result.retrying).toBe(false);
    expect(result.runFailed).toBe(true);

    const step = testDb.prepare("SELECT status FROM steps WHERE id = 's1'").get() as any;
    expect(step.status).toBe("failed");

    const run = testDb.prepare("SELECT status FROM runs WHERE id = 'run-1'").get() as any;
    expect(run.status).toBe("failed");
  });
});
