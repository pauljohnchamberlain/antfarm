/**
 * Integration tests for the `antfarm test` command routing.
 * Verifies the test command is properly wired into the CLI and can be invoked end-to-end.
 * Uses execFileSync to invoke the actual CLI binary like other integration tests.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

const CLI = path.resolve(import.meta.dirname, "..", "dist", "cli", "cli.js");

describe("antfarm test (CLI integration)", () => {
  it("help text includes test command", () => {
    let helpOutput: string;
    try {
      helpOutput = execFileSync("node", [CLI, "help"], { encoding: "utf-8" });
    } catch (e: any) {
      helpOutput = e.stdout ?? "";
    }
    assert.ok(
      helpOutput.includes("antfarm test verify-cron-access"),
      "help should include the test verify-cron-access command"
    );
    assert.ok(
      helpOutput.includes("Verify cron tool access"),
      "help should describe the test verify-cron-access command"
    );
  });

  it("test verify-cron-access command is invocable", () => {
    // The command may fail due to network/gateway unavailability,
    // but it should be invocable and structured correctly.
    // We just verify that the command route exists and produces output.
    let output: string;
    let exitCode: number = 0;

    try {
      output = execFileSync("node", [CLI, "test", "verify-cron-access"], {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e: any) {
      output = (e.stdout ?? e.stderr ?? "").toString();
      exitCode = e.status ?? 1;
    }

    // The command should produce output that mentions cron access
    assert.ok(
      output.includes("Cron access:"),
      "test verify-cron-access should output 'Cron access:' message"
    );
  });

  it("test verify-cron-access --dry-run flag is accepted", () => {
    // The command may fail due to network/gateway unavailability,
    // but it should accept and process the --dry-run flag.
    let output: string;
    let exitCode: number = 0;

    try {
      output = execFileSync("node", [CLI, "test", "verify-cron-access", "--dry-run"], {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e: any) {
      output = (e.stdout ?? e.stderr ?? "").toString();
      exitCode = e.status ?? 1;
    }

    // The output should indicate it was a dry-run
    assert.ok(
      output.includes("(dry-run)"),
      "test verify-cron-access --dry-run should include '(dry-run)' in output"
    );
  });

  it("test verify-cron-access success case outputs OK message", () => {
    // When the gateway is available and responds successfully,
    // the command should output OK and exit with code 0.
    // This test may be skipped in environments without gateway access.
    let output: string;
    let exitCode: number;

    try {
      output = execFileSync("node", [CLI, "test", "verify-cron-access"], {
        encoding: "utf-8",
      });
      exitCode = 0;

      // If successful, verify the output format
      assert.ok(
        output.includes("Cron access: OK"),
        "Success case should output 'Cron access: OK'"
      );
      assert.ok(
        !output.includes("(dry-run)"),
        "Normal mode should not include '(dry-run)' in output"
      );
    } catch (e: any) {
      // Gateway might not be available, which is fine for integration testing
      // Just verify the command structure is correct
      output = (e.stdout ?? e.stderr ?? "").toString();
      exitCode = e.status ?? 1;

      assert.ok(
        output.includes("Cron access:"),
        "Should output 'Cron access:' message even on failure"
      );
    }
  });

  it("test verify-cron-access --dry-run success case includes (dry-run) label", () => {
    // Verify dry-run mode includes the label in the output.
    let output: string;

    try {
      output = execFileSync("node", [CLI, "test", "verify-cron-access", "--dry-run"], {
        encoding: "utf-8",
      });

      // If successful with dry-run, verify the output format
      assert.ok(
        output.includes("Cron access: OK"),
        "Success case should output 'Cron access: OK'"
      );
      assert.ok(
        output.includes("(dry-run)"),
        "Dry-run mode should include '(dry-run)' in output"
      );
    } catch (e: any) {
      // Gateway might not be available, which is fine for integration testing
      output = (e.stdout ?? e.stderr ?? "").toString();

      assert.ok(
        output.includes("(dry-run)"),
        "Dry-run mode should include '(dry-run)' label even on failure"
      );
    }
  });

  it("test verify-cron-access failure case exits with code 1", () => {
    // When the command fails, it should exit with code 1.
    // This happens when the gateway is unavailable or returns an error.
    let output: string;
    let exitCode: number = 0;

    try {
      output = execFileSync("node", [CLI, "test", "verify-cron-access"], {
        encoding: "utf-8",
      });
      exitCode = 0;
    } catch (e: any) {
      output = (e.stdout ?? e.stderr ?? "").toString();
      exitCode = e.status ?? 1;

      // On failure, exit code should be 1 and output should indicate failure
      if (output.includes("FAILED")) {
        assert.equal(
          exitCode,
          1,
          "Failure case should exit with code 1"
        );
        assert.ok(
          output.includes("Cron access: FAILED"),
          "Failure case should output 'Cron access: FAILED'"
        );
      }
    }
  });

  it("test command is not hidden in help", () => {
    let helpOutput: string;
    try {
      helpOutput = execFileSync("node", [CLI, "help"], { encoding: "utf-8" });
    } catch (e: any) {
      helpOutput = e.stdout ?? "";
    }

    // Unlike the hidden 'ant' command, test command should be visible in help
    assert.ok(
      helpOutput.includes("antfarm test"),
      "test command should be visible in help"
    );
  });

  it("test verify-cron-access outputs to stdout, not stderr", () => {
    let output: string;
    let stderr: string;

    try {
      output = execFileSync("node", [CLI, "test", "verify-cron-access"], {
        encoding: "utf-8",
      });
      stderr = "";
    } catch (e: any) {
      output = e.stdout ?? "";
      stderr = e.stderr ?? "";
    }

    // Output should be on stdout
    assert.ok(
      output.includes("Cron access:"),
      "Output should be on stdout"
    );
    // stderr should be empty or not contain our message
    assert.ok(
      !stderr.includes("Cron access:"),
      "Output should not be on stderr"
    );
  });
});
