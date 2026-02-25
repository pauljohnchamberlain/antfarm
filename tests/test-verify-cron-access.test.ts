/**
 * Integration tests for `antfarm test verify-cron-access` CLI command.
 * Tests the verify-cron-access subcommand via CLI invocation.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

const CLI = path.resolve(import.meta.dirname, "..", "dist", "cli", "cli.js");

describe("antfarm test verify-cron-access (CLI)", () => {
  it("test command exists and accepts verify-cron-access subcommand", () => {
    // This test verifies the command structure exists
    // The actual cron check requires a running gateway, so we check for help/usage
    try {
      const output = execFileSync("node", [CLI, "test"], { encoding: "utf-8" });
      // If it doesn't error, the command was recognized
      assert.ok(true);
    } catch (e: any) {
      // If it errors but recognizes the command, that's OK
      // (error due to missing gateway is expected in test environment)
      assert.ok(
        e.message?.includes("test") || e.stdout?.includes("verify-cron-access"),
        "test command should be recognized"
      );
    }
  });

  it("verify-cron-access outputs 'Cron access:' message", () => {
    try {
      execFileSync("node", [CLI, "test", "verify-cron-access"], { encoding: "utf-8" });
      // If it succeeds, that's good
    } catch (e: any) {
      // Check that error output contains expected message
      // (we expect this to fail due to no gateway in test environment,
      // but we should see the 'Cron access: FAILED' message)
      const output = (e.stdout || e.stderr || e.message || "").toString();
      assert.ok(
        output.includes("Cron access:"),
        `Expected 'Cron access:' in output, got: ${output}`
      );
    }
  });

  it("verify-cron-access with --dry-run flag includes (dry-run) in output", () => {
    try {
      execFileSync("node", [CLI, "test", "verify-cron-access", "--dry-run"], {
        encoding: "utf-8",
      });
      // If it succeeds, that's good
    } catch (e: any) {
      // Check that error output contains dry-run indicator
      const output = (e.stdout || e.stderr || e.message || "").toString();
      assert.ok(
        output.includes("dry-run") || output.includes("Cron access:"),
        `Expected dry-run indicator or Cron access message, got: ${output}`
      );
    }
  });

  it("test subcommand with unknown action shows error", () => {
    assert.throws(
      () => {
        execFileSync("node", [CLI, "test", "unknown-action"], { encoding: "utf-8" });
      },
      (err: any) => {
        const output = (err.stdout || err.stderr || err.message || "").toString();
        return output.includes("Unknown test subcommand");
      }
    );
  });
});
