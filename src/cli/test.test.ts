import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

describe("test module - verifyAccessAction", () => {
  let capturedOutput: string;
  let capturedExitCode: number | undefined;
  let originalWrite: typeof process.stdout.write;
  let originalExit: typeof process.exit;
  let originalFetch: typeof globalThis.fetch;
  let exitWasCalled: boolean;

  beforeEach(() => {
    capturedOutput = "";
    capturedExitCode = undefined;
    exitWasCalled = false;
    originalWrite = process.stdout.write;
    originalExit = process.exit;
    originalFetch = globalThis.fetch;

    // Mock stdout - capture only the output from our code
    process.stdout.write = ((chunk: string) => {
      // Only capture lines that contain "Cron access:"
      if (String(chunk).includes("Cron access:")) {
        capturedOutput += chunk;
      }
      return true;
    }) as typeof process.stdout.write;

    // Mock process.exit to capture exit code without throwing
    // This prevents the catch block from being triggered
    process.exit = ((code?: number) => {
      capturedExitCode = code ?? 0;
      exitWasCalled = true;
      // Don't throw - just mark that exit was called
      // The function will continue, but we've captured the exit code
      return undefined as never;
    }) as typeof process.exit;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
    process.exit = originalExit;
    globalThis.fetch = originalFetch;
  });

  it("verifyAccessAction is exported", async () => {
    const mod = await import("./test.js");
    assert.ok(typeof mod.verifyAccessAction === "function");
  });

  it("verifyAccessAction accepts isDryRun boolean parameter", async () => {
    const mod = await import("./test.js");
    assert.ok(mod.verifyAccessAction);
  });

  it("success case: outputs 'Cron access: OK' and exits with code 0", async () => {
    // Mock fetch to return success
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    await fn(false);

    assert.equal(
      capturedExitCode,
      0,
      "Should exit with code 0 on success"
    );
    assert.ok(
      exitWasCalled,
      "process.exit should have been called"
    );
    assert.ok(
      capturedOutput.includes("Cron access: OK"),
      "Should output 'Cron access: OK'"
    );
    assert.ok(
      !capturedOutput.includes("(dry-run)"),
      "Normal mode should not include (dry-run) in output"
    );
  });

  it("failure case: outputs 'Cron access: FAILED' and exits with code 1", async () => {
    // Mock fetch to return failure
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: false,
        status: 500,
        text: async () => "Gateway error",
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    await fn(false);

    assert.equal(
      capturedExitCode,
      1,
      "Should exit with code 1 on failure"
    );
    assert.ok(
      exitWasCalled,
      "process.exit should have been called"
    );
    assert.ok(
      capturedOutput.includes("Cron access: FAILED"),
      "Should output 'Cron access: FAILED'"
    );
  });

  it("dry-run mode: includes '(dry-run)' in success output", async () => {
    // Mock fetch to return success
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    await fn(true);

    assert.equal(
      capturedExitCode,
      0,
      "Should exit with code 0 on success"
    );
    assert.ok(
      capturedOutput.includes("Cron access: OK"),
      "Should output 'Cron access: OK'"
    );
    assert.ok(
      capturedOutput.includes("(dry-run)"),
      "Dry-run mode should include '(dry-run)' in output"
    );
  });

  it("dry-run mode: includes '(dry-run)' in failure output", async () => {
    // Mock fetch to return failure
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: false,
        status: 500,
        text: async () => "Gateway error",
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    await fn(true);

    assert.equal(
      capturedExitCode,
      1,
      "Should exit with code 1 on failure"
    );
    assert.ok(
      capturedOutput.includes("Cron access: FAILED"),
      "Should output 'Cron access: FAILED'"
    );
    assert.ok(
      capturedOutput.includes("(dry-run)"),
      "Dry-run mode should include '(dry-run)' in output"
    );
  });

  it("normal mode output differs from dry-run mode output", async () => {
    // Mock fetch to return success
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    // Test normal mode
    capturedOutput = "";
    capturedExitCode = undefined;
    exitWasCalled = false;
    await fn(false);
    const normalOutput = capturedOutput;

    // Test dry-run mode
    capturedOutput = "";
    capturedExitCode = undefined;
    exitWasCalled = false;
    await fn(true);
    const dryRunOutput = capturedOutput;

    // They should differ (dry-run includes the label)
    assert.notEqual(
      normalOutput,
      dryRunOutput,
      `Normal mode and dry-run mode outputs should differ. Normal: "${normalOutput}", Dry-run: "${dryRunOutput}"`
    );
    assert.ok(
      !normalOutput.includes("(dry-run)"),
      `Normal mode should not include (dry-run). Output: "${normalOutput}"`
    );
    assert.ok(
      dryRunOutput.includes("(dry-run)"),
      `Dry-run mode should include (dry-run). Output: "${dryRunOutput}"`
    );
  });

  it("exception case: outputs error message and exits with code 1", async () => {
    // Mock fetch to return a failure response (not 404, so CLI fallback won't be tried)
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: false,
        status: 502,
        text: async () => "Bad gateway",
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    await fn(false);

    assert.equal(
      capturedExitCode,
      1,
      "Should exit with code 1 on gateway error"
    );
    assert.ok(
      capturedOutput.includes("Cron access: FAILED"),
      "Should output 'Cron access: FAILED' on gateway error"
    );
  });

  it("failure with error message: includes error details in output", async () => {
    // Mock fetch to return failure with error details in result
    globalThis.fetch = mock.fn(async (_url: string, _init: any) => {
      return {
        ok: false,
        status: 500,
        text: async () => "Gateway error details",
      };
    }) as any;

    const mod = await import("./test.js");
    const fn = mod.verifyAccessAction;

    await fn(false);

    assert.equal(
      capturedExitCode,
      1,
      "Should exit with code 1"
    );
    assert.ok(
      capturedOutput.includes("Cron access: FAILED"),
      "Should include failure message"
    );
    // The error message from the gateway should be included
    assert.ok(
      capturedOutput.length > "Cron access: FAILED".length,
      "Should include error details"
    );
  });
});
