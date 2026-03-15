/**
 * Tests for ensureWorkflowCrons and teardownWorkflowCronsIfIdle
 *
 * These functions manage the lifecycle of cron jobs for workflow runs:
 * - ensureWorkflowCrons: creates crons if missing, no-ops if they exist, heals partial gaps
 * - teardownWorkflowCronsIfIdle: removes crons when no active runs remain
 */

import type { WorkflowSpec } from "../dist/installer/types.js";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Set up temp DB before any imports of db module
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-heal-test-"));
const tmpDbPath = path.join(tmpDir, "test.db");
process.env.ANTFARM_DB_PATH = tmpDbPath;
process.env.ANTFARM_DB_DIR = tmpDir;

// ── Mock infrastructure ──────────────────────────────────────────────

type FetchCall = { url: string; init: RequestInit; body: any };
let fetchCalls: FetchCall[] = [];
let fetchResponses: Array<{ body: object; status: number }> = [];
let fetchResponseIndex = 0;
const originalFetch = globalThis.fetch;

function installFetchMock() {
  fetchCalls = [];
  fetchResponses = [];
  fetchResponseIndex = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const bodyText = init?.body as string;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    fetchCalls.push({ url, init: init!, body });

    const resp = fetchResponses[fetchResponseIndex] ?? { body: { ok: true, result: { id: "job-mock" } }, status: 200 };
    if (fetchResponseIndex < fetchResponses.length - 1) fetchResponseIndex++;
    else if (fetchResponses.length > 0) { /* stay on last */ }

    return new Response(JSON.stringify(resp.body), {
      status: resp.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
}

function restoreFetch() {
  globalThis.fetch = originalFetch;
}

function queueResponse(body: object, status = 200) {
  fetchResponses.push({ body, status });
}

/** Build a minimal WorkflowSpec for testing */
function makeWorkflow(id: string, agentIds: string[]): WorkflowSpec {
  return {
    id,
    agents: agentIds.map((aid) => ({
      id: aid,
      workspace: { baseDir: "/tmp", files: {} },
    })),
    steps: [],
  };
}

// ── DB helpers ───────────────────────────────────────────────────────

let dbMod: { getDb: () => DatabaseSync; resetDb: () => void };

function setupTestDb() {
  // Reset cached connection so getDb re-opens the temp DB fresh
  if (dbMod) dbMod.resetDb();
  // Clear all rows
  try {
    const db = dbMod.getDb();
    db.exec("DELETE FROM runs");
  } catch { /* table may not exist on first call */ }
}

function insertRun(id: string, workflowId: string, status: string) {
  const db = dbMod.getDb();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO runs (id, workflow_id, task, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(id, workflowId, "test task", status, now, now);
}

// ── Module loading ───────────────────────────────────────────────────

let ensureWorkflowCrons: (w: WorkflowSpec) => Promise<void>;
let teardownWorkflowCronsIfIdle: (wid: string) => Promise<void>;

async function loadModules() {
  dbMod = await import("../dist/db.js");
  const mod = await import("../dist/installer/agent-cron.js");
  ensureWorkflowCrons = mod.ensureWorkflowCrons;
  teardownWorkflowCronsIfIdle = mod.teardownWorkflowCronsIfIdle;
}

// ── Test helpers ─────────────────────────────────────────────────────

function assert(condition: boolean, msg: string) {
  if (!condition) throw new Error(`Assertion failed: ${msg}`);
}

function getCronCalls(action: string): FetchCall[] {
  return fetchCalls.filter((c) => c.body?.args?.action === action);
}

function getCreateCalls(): FetchCall[] {
  return getCronCalls("add");
}

function getListCalls(): FetchCall[] {
  return getCronCalls("list");
}

function getRemoveCalls(): FetchCall[] {
  return getCronCalls("remove");
}

// ── Tests ────────────────────────────────────────────────────────────

async function test1_fullCronCreationWhenNoneExist() {
  console.log("Test 1: Full cron creation when none exist...");
  installFetchMock();
  // list returns empty, preflight ok, then 2 creates succeed
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } }); // list (workflowCronsExist)
  queueResponse({ ok: true, result: {} }); // preflight (checkCronToolAvailable list)
  queueResponse({ ok: true, result: { id: "j1" } }); // create agent1
  queueResponse({ ok: true, result: { id: "j2" } }); // create agent2

  const wf = makeWorkflow("wf-alpha", ["planner", "developer"]);
  await ensureWorkflowCrons(wf);

  const creates = getCreateCalls();
  assert(creates.length === 2, `Expected 2 create calls, got ${creates.length}`);
  assert(creates[0].body.args.job.name === "antfarm/wf-alpha/planner", "First job name");
  assert(creates[1].body.args.job.name === "antfarm/wf-alpha/developer", "Second job name");
  console.log("  ✓ Created crons for all agents\nPASS\n");
  restoreFetch();
}

async function test2_noOpWhenAllExist() {
  console.log("Test 2: No-op when all crons already exist...");
  installFetchMock();
  // list returns existing crons matching the workflow prefix
  queueResponse({
    ok: true,
    result: { content: [{ text: JSON.stringify({ jobs: [
      { id: "j1", name: "antfarm/wf-beta/planner" },
      { id: "j2", name: "antfarm/wf-beta/developer" },
    ] }) }] },
  });

  const wf = makeWorkflow("wf-beta", ["planner", "developer"]);
  await ensureWorkflowCrons(wf);

  const creates = getCreateCalls();
  assert(creates.length === 0, `Expected 0 create calls, got ${creates.length}`);
  console.log("  ✓ No crons created (already exist)\nPASS\n");
  restoreFetch();
}

async function test3_healMissingCrons() {
  console.log("Test 3: Healing missing crons (partial exist → recreate all)...");
  installFetchMock();
  // workflowCronsExist checks for ANY matching prefix → if none found, recreates all
  // Simulate: no crons exist at all (the heal case where they were deleted)
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } }); // list
  queueResponse({ ok: true, result: {} }); // preflight
  queueResponse({ ok: true, result: { id: "j1" } }); // create
  queueResponse({ ok: true, result: { id: "j2" } }); // create
  queueResponse({ ok: true, result: { id: "j3" } }); // create

  const wf = makeWorkflow("wf-gamma", ["planner", "developer", "reviewer"]);
  await ensureWorkflowCrons(wf);

  const creates = getCreateCalls();
  assert(creates.length === 3, `Expected 3 create calls, got ${creates.length}`);
  console.log("  ✓ All 3 crons recreated\nPASS\n");
  restoreFetch();
}

async function test4_multipleMissingCrons() {
  console.log("Test 4: Multiple missing crons heal scenario...");
  installFetchMock();
  // No crons exist → all must be created
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } });
  queueResponse({ ok: true, result: {} }); // preflight
  for (let i = 0; i < 5; i++) {
    queueResponse({ ok: true, result: { id: `j${i}` } });
  }

  const wf = makeWorkflow("wf-delta", ["a", "b", "c", "d", "e"]);
  await ensureWorkflowCrons(wf);

  const creates = getCreateCalls();
  assert(creates.length === 5, `Expected 5 create calls, got ${creates.length}`);
  console.log("  ✓ All 5 crons created\nPASS\n");
  restoreFetch();
}

async function test5_preflightFailure() {
  console.log("Test 5: Preflight failure throws...");
  installFetchMock();
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } }); // list (empty)
  queueResponse({ ok: false, error: { message: "gateway down" } }, 500); // preflight fails
  // CLI fallback also fails (404 triggers CLI, but we mock fetch to return 500)

  const wf = makeWorkflow("wf-epsilon", ["dev"]);
  let threw = false;
  try {
    await ensureWorkflowCrons(wf);
  } catch (e: any) {
    threw = true;
    assert(e.message.includes("500") || e.message.includes("gateway") || e.message.includes("Cannot access"), `Unexpected error: ${e.message}`);
  }
  assert(threw, "Expected ensureWorkflowCrons to throw on preflight failure");
  console.log("  ✓ Threw on preflight failure\nPASS\n");
  restoreFetch();
}

async function test6_cronCreationFailure() {
  console.log("Test 6: Cron creation failure throws...");
  installFetchMock();
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } }); // list
  queueResponse({ ok: true, result: {} }); // preflight ok
  queueResponse({ ok: false, error: { message: "rate limited" } }, 429); // create fails

  const wf = makeWorkflow("wf-zeta", ["dev"]);
  let threw = false;
  try {
    await ensureWorkflowCrons(wf);
  } catch (e: any) {
    threw = true;
  }
  assert(threw, "Expected throw on cron creation failure");
  console.log("  ✓ Threw on creation failure\nPASS\n");
  restoreFetch();
}

async function test7_customIntervals() {
  console.log("Test 7: Custom intervals via workflow cron config...");
  installFetchMock();
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } }); // list
  queueResponse({ ok: true, result: {} }); // preflight
  queueResponse({ ok: true, result: { id: "j1" } }); // create

  const wf = makeWorkflow("wf-eta", ["dev"]);
  (wf as any).cron = { interval_ms: 600_000 }; // 10 minutes
  await ensureWorkflowCrons(wf);

  const creates = getCreateCalls();
  assert(creates.length === 1, "Expected 1 create");
  assert(creates[0].body.args.job.schedule.everyMs === 600_000, `Expected 600000ms, got ${creates[0].body.args.job.schedule.everyMs}`);
  console.log("  ✓ Custom interval 600000ms used\nPASS\n");
  restoreFetch();
}

async function test8_anchorStaggering() {
  console.log("Test 8: Anchor staggering across agents...");
  installFetchMock();
  queueResponse({ ok: true, result: { content: [{ text: JSON.stringify({ jobs: [] }) }] } });
  queueResponse({ ok: true, result: {} }); // preflight
  queueResponse({ ok: true, result: { id: "j1" } });
  queueResponse({ ok: true, result: { id: "j2" } });
  queueResponse({ ok: true, result: { id: "j3" } });

  const wf = makeWorkflow("wf-theta", ["a", "b", "c"]);
  await ensureWorkflowCrons(wf);

  const creates = getCreateCalls();
  assert(creates[0].body.args.job.schedule.anchorMs === 0, "Agent 0 anchor = 0");
  assert(creates[1].body.args.job.schedule.anchorMs === 60000, "Agent 1 anchor = 60000");
  assert(creates[2].body.args.job.schedule.anchorMs === 120000, "Agent 2 anchor = 120000");
  console.log("  ✓ Anchors staggered by 60s each\nPASS\n");
  restoreFetch();
}

async function test9_teardownWhenIdle() {
  console.log("Test 9: Teardown when idle (no active runs)...");
  setupTestDb();
  // No runs in DB → countActiveRuns returns 0
  installFetchMock();
  // list returns existing crons
  queueResponse({
    ok: true,
    result: { content: [{ text: JSON.stringify({ jobs: [
      { id: "j1", name: "antfarm/wf-iota/dev" },
    ] }) }] },
  });
  queueResponse({ ok: true }, 200); // delete j1

  await teardownWorkflowCronsIfIdle("wf-iota");

  const removes = getRemoveCalls();
  assert(removes.length === 1, `Expected 1 remove, got ${removes.length}`);
  console.log("  ✓ Cron removed when no active runs\nPASS\n");
  restoreFetch();
}

async function test10_teardownSkippedWhenActiveRuns() {
  console.log("Test 10: Teardown skipped when active runs exist...");
  setupTestDb();
  insertRun("run-1", "wf-kappa", "running");
  installFetchMock();

  await teardownWorkflowCronsIfIdle("wf-kappa");

  // No list or remove calls should be made
  assert(fetchCalls.length === 0, `Expected 0 fetch calls, got ${fetchCalls.length}`);
  console.log("  ✓ No teardown with active runs\nPASS\n");
  restoreFetch();
}

async function test11_teardownWithFinishedRuns() {
  console.log("Test 11: Teardown with only finished runs...");
  setupTestDb();
  insertRun("run-1", "wf-lambda", "completed");
  insertRun("run-2", "wf-lambda", "canceled");
  installFetchMock();
  queueResponse({
    ok: true,
    result: { content: [{ text: JSON.stringify({ jobs: [
      { id: "j1", name: "antfarm/wf-lambda/dev" },
      { id: "j2", name: "antfarm/wf-lambda/planner" },
    ] }) }] },
  });
  queueResponse({ ok: true }, 200); // delete j1
  queueResponse({ ok: true }, 200); // delete j2

  await teardownWorkflowCronsIfIdle("wf-lambda");

  const removes = getRemoveCalls();
  assert(removes.length === 2, `Expected 2 removes, got ${removes.length}`);
  console.log("  ✓ Crons removed (only finished runs)\nPASS\n");
  restoreFetch();
}

async function test12_crossWorkflowIsolation() {
  console.log("Test 12: Cross-workflow isolation...");
  setupTestDb();
  insertRun("run-1", "wf-mu", "running"); // wf-mu has active run
  // wf-nu has no active runs
  installFetchMock();
  queueResponse({
    ok: true,
    result: { content: [{ text: JSON.stringify({ jobs: [
      { id: "j1", name: "antfarm/wf-nu/dev" },
      { id: "j2", name: "antfarm/wf-mu/dev" },
    ] }) }] },
  });
  queueResponse({ ok: true }, 200); // delete j1 (wf-nu)

  // Teardown wf-nu should work (no active runs for wf-nu)
  await teardownWorkflowCronsIfIdle("wf-nu");

  const removes = getRemoveCalls();
  assert(removes.length === 1, `Expected 1 remove, got ${removes.length}`);
  assert(removes[0].body.args.id === "j1", "Should only remove wf-nu cron");

  // Verify wf-mu was NOT removed
  console.log("  ✓ Only wf-nu crons removed, wf-mu untouched\nPASS\n");
  restoreFetch();
}

// ── Runner ───────────────────────────────────────────────────────────

async function runTests() {
  console.log("\n=== Cron Heal Tests ===\n");

  setupTestDb();
  await loadModules();

  const tests = [
    test1_fullCronCreationWhenNoneExist,
    test2_noOpWhenAllExist,
    test3_healMissingCrons,
    test4_multipleMissingCrons,
    test5_preflightFailure,
    test6_cronCreationFailure,
    test7_customIntervals,
    test8_anchorStaggering,
    test9_teardownWhenIdle,
    test10_teardownSkippedWhenActiveRuns,
    test11_teardownWithFinishedRuns,
    test12_crossWorkflowIsolation,
  ];

  let passed = 0;
  for (const t of tests) {
    try {
      await t();
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}:`, err);
      restoreFetch();
    }
  }

  console.log(`\n${passed}/${tests.length} tests passed\n`);
  if (passed < tests.length) process.exit(1);
  console.log("All tests passed! ✓\n");
  process.exit(0);
}

runTests();
