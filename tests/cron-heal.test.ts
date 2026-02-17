import { describe, it, expect, beforeEach, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";

// ── Mocks ────────────────────────────────────────────────────────────

let testDb: DatabaseSync;

vi.mock("../src/db.js", () => ({
  getDb: () => testDb,
  getDbPath: () => ":memory:",
}));

const createAgentCronJobMock = vi.fn().mockResolvedValue({ ok: true, id: "job-1" });
const listCronJobsMock = vi.fn().mockResolvedValue({ ok: true, jobs: [] });
const deleteAgentCronJobsMock = vi.fn().mockResolvedValue(undefined);
const checkCronToolAvailableMock = vi.fn().mockResolvedValue({ ok: true });

vi.mock("../src/installer/gateway-api.js", () => ({
  createAgentCronJob: (...args: any[]) => createAgentCronJobMock(...args),
  listCronJobs: (...args: any[]) => listCronJobsMock(...args),
  deleteAgentCronJobs: (...args: any[]) => deleteAgentCronJobsMock(...args),
  checkCronToolAvailable: (...args: any[]) => checkCronToolAvailableMock(...args),
}));

vi.mock("../src/installer/paths.js", () => ({
  resolveAntfarmCli: () => "/mock/antfarm-cli.js",
}));

import { ensureWorkflowCrons, teardownWorkflowCronsIfIdle } from "../src/installer/agent-cron.js";
import type { WorkflowSpec } from "../src/installer/types.js";

// ── Helpers ──────────────────────────────────────────────────────────

function makeWorkflow(agentIds: string[], id = "test-wf"): WorkflowSpec {
  return {
    id,
    agents: agentIds.map((a) => ({
      id: a,
      workspace: { system: "", agents: "", tools: "" },
    })),
    steps: [],
  };
}

function initTestDb() {
  testDb = new DatabaseSync(":memory:");
  testDb.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      task_title TEXT,
      created_at TEXT,
      finished_at TEXT
    );
  `);
}

// ── Tests ────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  createAgentCronJobMock.mockResolvedValue({ ok: true, id: "job-1" });
  listCronJobsMock.mockResolvedValue({ ok: true, jobs: [] });
  deleteAgentCronJobsMock.mockResolvedValue(undefined);
  checkCronToolAvailableMock.mockResolvedValue({ ok: true });
  initTestDb();
});

describe("ensureWorkflowCrons", () => {
  it("creates all crons when none exist", async () => {
    listCronJobsMock.mockResolvedValue({ ok: true, jobs: [] });
    const wf = makeWorkflow(["planner", "developer", "reviewer"]);

    await ensureWorkflowCrons(wf);

    // setupAgentCrons creates one job per agent
    expect(createAgentCronJobMock).toHaveBeenCalledTimes(3);
    expect(createAgentCronJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "antfarm/test-wf/planner" })
    );
    expect(createAgentCronJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "antfarm/test-wf/developer" })
    );
    expect(createAgentCronJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "antfarm/test-wf/reviewer" })
    );
  });

  it("no-ops when all crons already exist", async () => {
    listCronJobsMock.mockResolvedValue({
      ok: true,
      jobs: [
        { id: "j1", name: "antfarm/test-wf/planner" },
        { id: "j2", name: "antfarm/test-wf/developer" },
      ],
    });
    const wf = makeWorkflow(["planner", "developer"]);

    await ensureWorkflowCrons(wf);

    expect(createAgentCronJobMock).not.toHaveBeenCalled();
  });

  it("heals by creating only missing cron jobs", async () => {
    listCronJobsMock.mockResolvedValue({
      ok: true,
      jobs: [
        { id: "j1", name: "antfarm/test-wf/planner" },
        // developer is missing
        { id: "j3", name: "antfarm/test-wf/reviewer" },
      ],
    });
    const wf = makeWorkflow(["planner", "developer", "reviewer"]);

    await ensureWorkflowCrons(wf);

    // Should only create the missing "developer" cron
    expect(createAgentCronJobMock).toHaveBeenCalledTimes(1);
    expect(createAgentCronJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "antfarm/test-wf/developer",
        agentId: "test-wf/developer",
      })
    );
  });

  it("heals multiple missing crons at once", async () => {
    listCronJobsMock.mockResolvedValue({
      ok: true,
      jobs: [
        { id: "j1", name: "antfarm/test-wf/planner" },
      ],
    });
    const wf = makeWorkflow(["planner", "developer", "reviewer"]);

    await ensureWorkflowCrons(wf);

    expect(createAgentCronJobMock).toHaveBeenCalledTimes(2);
    const names = createAgentCronJobMock.mock.calls.map((c: any[]) => c[0].name);
    expect(names).toContain("antfarm/test-wf/developer");
    expect(names).toContain("antfarm/test-wf/reviewer");
  });

  it("throws when preflight check fails during heal", async () => {
    listCronJobsMock.mockResolvedValue({
      ok: true,
      jobs: [{ id: "j1", name: "antfarm/test-wf/planner" }],
    });
    checkCronToolAvailableMock.mockResolvedValue({
      ok: false,
      error: "cron unavailable",
    });
    const wf = makeWorkflow(["planner", "developer"]);

    await expect(ensureWorkflowCrons(wf)).rejects.toThrow("cron unavailable");
    expect(createAgentCronJobMock).not.toHaveBeenCalled();
  });

  it("throws when creating a missing cron fails", async () => {
    listCronJobsMock.mockResolvedValue({
      ok: true,
      jobs: [{ id: "j1", name: "antfarm/test-wf/planner" }],
    });
    createAgentCronJobMock.mockResolvedValue({ ok: false, error: "gateway down" });
    const wf = makeWorkflow(["planner", "developer"]);

    await expect(ensureWorkflowCrons(wf)).rejects.toThrow(
      /Failed to create cron job for missing agent "developer"/
    );
  });

  it("uses custom interval from workflow cron config", async () => {
    listCronJobsMock.mockResolvedValue({ ok: true, jobs: [] });
    const wf = makeWorkflow(["planner"]);
    (wf as any).cron = { interval_ms: 600_000 };

    await ensureWorkflowCrons(wf);

    expect(createAgentCronJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        schedule: expect.objectContaining({ everyMs: 600_000 }),
      })
    );
  });

  it("staggers anchor times by agent index", async () => {
    listCronJobsMock.mockResolvedValue({ ok: true, jobs: [] });
    const wf = makeWorkflow(["a", "b", "c"]);

    await ensureWorkflowCrons(wf);

    const anchors = createAgentCronJobMock.mock.calls.map(
      (c: any[]) => c[0].schedule.anchorMs
    );
    expect(anchors).toEqual([0, 60_000, 120_000]);
  });
});

describe("teardownWorkflowCronsIfIdle", () => {
  it("removes crons when no active runs exist", async () => {
    // No runs in DB = 0 active
    await teardownWorkflowCronsIfIdle("test-wf");

    expect(deleteAgentCronJobsMock).toHaveBeenCalledWith("antfarm/test-wf/");
  });

  it("keeps crons when active runs exist", async () => {
    testDb.exec(`
      INSERT INTO runs (id, workflow_id, status, task_title, created_at)
      VALUES ('run-1', 'test-wf', 'running', 'test', '2026-01-01');
    `);

    await teardownWorkflowCronsIfIdle("test-wf");

    expect(deleteAgentCronJobsMock).not.toHaveBeenCalled();
  });

  it("removes crons when all runs are finished", async () => {
    testDb.exec(`
      INSERT INTO runs (id, workflow_id, status, task_title, created_at)
      VALUES ('run-1', 'test-wf', 'done', 'test', '2026-01-01');
    `);
    testDb.exec(`
      INSERT INTO runs (id, workflow_id, status, task_title, created_at)
      VALUES ('run-2', 'test-wf', 'failed', 'test2', '2026-01-01');
    `);

    await teardownWorkflowCronsIfIdle("test-wf");

    expect(deleteAgentCronJobsMock).toHaveBeenCalledWith("antfarm/test-wf/");
  });

  it("ignores runs from other workflows", async () => {
    testDb.exec(`
      INSERT INTO runs (id, workflow_id, status, task_title, created_at)
      VALUES ('run-1', 'other-wf', 'running', 'test', '2026-01-01');
    `);

    await teardownWorkflowCronsIfIdle("test-wf");

    expect(deleteAgentCronJobsMock).toHaveBeenCalledWith("antfarm/test-wf/");
  });
});
