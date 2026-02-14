/**
 * Regression test: cron agent routing must use workflow agent mapping
 *
 * Bug: Cron execution resolved to the default main agent instead of the
 * per-workflow agent specified in the workflow definition. This test ensures
 * agentId flows correctly through both the HTTP and CLI paths of
 * createAgentCronJob.
 */

import { createAgentCronJob } from "../dist/installer/gateway-api.js";

// ── Helpers ──────────────────────────────────────────────────────────

/** Capture what createAgentCronJob sends over HTTP by mocking global fetch. */
function mockFetch(responseBody: object, status = 200) {
  const calls: Array<{ url: string; init: RequestInit; body: any }> = [];
  const original = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const bodyText = init?.body as string;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    calls.push({ url, init: init!, body });
    return new Response(JSON.stringify(responseBody), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  return { calls, restore: () => { globalThis.fetch = original; } };
}

function makeTestJob(workflowId: string, agentSlug: string) {
  const agentId = `${workflowId}/${agentSlug}`;
  return {
    name: `antfarm/${agentId}`,
    schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: 0 },
    sessionTarget: "isolated",
    agentId,
    payload: { kind: "agentTurn", message: "test prompt" },
    enabled: true,
  };
}

// ── Tests ────────────────────────────────────────────────────────────

async function testHttpPathIncludesAgentId(): Promise<void> {
  console.log("Test: HTTP path sends agentId inside job object...");

  const mock = mockFetch({ ok: true, result: { id: "job-123" } });
  try {
    const job = makeTestJob("test-workflow", "developer");
    const result = await createAgentCronJob(job);

    if (!result.ok) {
      throw new Error(`createAgentCronJob failed: ${result.error}`);
    }
    if (mock.calls.length === 0) {
      throw new Error("No HTTP call was made");
    }

    const httpBody = mock.calls[0].body;
    // The job is passed inside args
    const sentJob = httpBody?.args?.job;

    if (!sentJob) {
      throw new Error("No job object found in HTTP request body args");
    }
    if (sentJob.agentId !== "test-workflow/developer") {
      throw new Error(
        `Expected agentId "test-workflow/developer" in HTTP body, got "${sentJob.agentId}"`
      );
    }

    console.log("  ✓ HTTP body contains agentId in job object");
    console.log("  ✓ agentId value matches: test-workflow/developer");
    console.log("PASS: HTTP path includes agentId\n");
  } finally {
    mock.restore();
  }
}

async function testHttpPathPreservesAllJobFields(): Promise<void> {
  console.log("Test: HTTP path preserves all job fields...");

  const mock = mockFetch({ ok: true, result: { id: "job-456" } });
  try {
    const job = makeTestJob("test-workflow", "planner");
    const result = await createAgentCronJob(job);

    if (!result.ok) throw new Error(`Failed: ${result.error}`);

    const sentJob = mock.calls[0].body?.args?.job;

    // Verify all critical fields are present
    const checks: Array<[string, any, any]> = [
      ["name", sentJob?.name, "antfarm/test-workflow/planner"],
      ["sessionTarget", sentJob?.sessionTarget, "isolated"],
      ["agentId", sentJob?.agentId, "test-workflow/planner"],
      ["payload.kind", sentJob?.payload?.kind, "agentTurn"],
      ["enabled", sentJob?.enabled, true],
      ["schedule.kind", sentJob?.schedule?.kind, "every"],
    ];

    for (const [field, actual, expected] of checks) {
      if (actual !== expected) {
        throw new Error(`Expected ${field} = ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
      }
      console.log(`  ✓ ${field} = ${JSON.stringify(actual)}`);
    }

    console.log("PASS: All job fields preserved\n");
  } finally {
    mock.restore();
  }
}

async function testHttpPathIncludesAgentIdAtArgsLevel(): Promise<void> {
  console.log("Test: HTTP path sends agentId at args level (sibling to job)...");

  const mock = mockFetch({ ok: true, result: { id: "job-789" } });
  try {
    const job = makeTestJob("feature-dev", "developer");
    const result = await createAgentCronJob(job);

    if (!result.ok) throw new Error(`Failed: ${result.error}`);

    const httpBody = mock.calls[0].body;
    const argsAgentId = httpBody?.args?.agentId;
    const jobAgentId = httpBody?.args?.job?.agentId;

    if (argsAgentId !== "feature-dev/developer") {
      throw new Error(
        `Expected agentId "feature-dev/developer" at args level, got "${argsAgentId}"`
      );
    }
    console.log("  ✓ agentId at args level: feature-dev/developer");

    if (jobAgentId !== "feature-dev/developer") {
      throw new Error(
        `Expected agentId "feature-dev/developer" in job object too, got "${jobAgentId}"`
      );
    }
    console.log("  ✓ agentId preserved in job object for debugging");
    console.log("PASS: agentId at both args and job levels\n");
  } finally {
    mock.restore();
  }
}

async function testCliPathShouldPassAgentFlag(): Promise<void> {
  console.log("Test: CLI fallback path should include --agent flag...");

  // We can't easily mock execFile, so this is a source-level verification.
  // Read the gateway-api source and confirm the CLI fallback path includes
  // the agentId in the args it builds.
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");

  const sourceFile = join(
    import.meta.dirname ?? new URL(".", import.meta.url).pathname,
    "..",
    "src",
    "installer",
    "gateway-api.ts"
  );
  const source = readFileSync(sourceFile, "utf-8");

  // Find the createAgentCronJob function's CLI fallback section
  // The current code builds CLI args but does NOT pass --agent — that's the bug.
  // This test documents the expected behavior: agentId SHOULD be passed.

  // Check if the source contains the agentId → --agent mapping
  const hasAgentCliArg = source.includes('--agent') && source.includes('job.agentId');

  if (!hasAgentCliArg) {
    throw new Error(
      "CLI fallback does NOT pass --agent flag with job.agentId. " +
      "This is the core bug — cron jobs will route to the main agent instead of the workflow agent."
    );
  }
  console.log("  ✓ CLI fallback passes --agent flag with agentId");

  // Verify the job object structure carries agentId regardless
  const job = makeTestJob("test-workflow", "reviewer");
  if (job.agentId !== "test-workflow/reviewer") {
    throw new Error("agentId not set on job object");
  }
  console.log("  ✓ Job object carries agentId: test-workflow/reviewer");
  console.log("PASS: CLI agent flag test complete\n");
}

// ── Runner ───────────────────────────────────────────────────────────

async function runTests(): Promise<void> {
  console.log("\n=== Agent Cron Routing Tests ===\n");

  try {
    await testHttpPathIncludesAgentId();
    await testHttpPathPreservesAllJobFields();
    await testHttpPathIncludesAgentIdAtArgsLevel();
    await testCliPathShouldPassAgentFlag();
    console.log("All tests passed! ✓\n");
    process.exit(0);
  } catch (err) {
    console.error("\nFAIL:", err);
    process.exit(1);
  }
}

runTests();
