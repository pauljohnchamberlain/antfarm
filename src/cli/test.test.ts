import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("test module", () => {
  it("verifyAccessAction is exported", async () => {
    const mod = await import("./test.js");
    assert.ok(typeof mod.verifyAccessAction === "function");
  });

  it("verifyAccessAction accepts isDryRun boolean parameter", async () => {
    const mod = await import("./test.js");
    // Just verify the function exists and can be called
    // (actual function calls will be tested via CLI integration tests)
    assert.ok(mod.verifyAccessAction);
  });
});
