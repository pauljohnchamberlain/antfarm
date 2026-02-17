import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as gatewayApi from "../src/installer/gateway-api.js";

describe("createAgentCronJob agent routing", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("sends workflow agentId in HTTP job payload and args-level override", async () => {
    let capturedBody: any = null;

    globalThis.fetch = vi.fn(async (_input: any, init?: RequestInit) => {
      capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
      return new Response(JSON.stringify({ ok: true, result: { id: "job-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    const result = await gatewayApi.createAgentCronJob({
      name: "antfarm/feature-dev/developer",
      schedule: { kind: "every", everyMs: 300_000, anchorMs: 0 },
      sessionTarget: "isolated",
      agentId: "feature-dev/developer",
      payload: { kind: "agentTurn", message: "prompt" },
      enabled: true,
    });

    expect(result.ok).toBe(true);
    expect(capturedBody?.args?.job?.agentId).toBe("feature-dev/developer");
    expect(capturedBody?.args?.agentId).toBe("feature-dev/developer");
    expect(capturedBody?.args?.job?.sessionTarget).toBe("isolated");
  });

  it("includes CLI --agent mapping for fallback path", () => {
    const sourcePath = join(process.cwd(), "src", "installer", "gateway-api.ts");
    const source = readFileSync(sourcePath, "utf8");

    expect(source).toMatch(/args\.push\("--agent",\s*(job|normalizedJob)\.agentId\)/);
    expect(source).toContain("cron\", \"add\"");
  });
});
