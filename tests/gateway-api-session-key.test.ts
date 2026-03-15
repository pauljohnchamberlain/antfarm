import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";

describe("gateway-api cron sessionKey regression", () => {
  it("uses agent-scoped sessionKey for cron HTTP operations", async () => {
    const mod = await import(`../dist/installer/gateway-api.js?v=session-key-${Date.now()}`);
    const originalFetch = globalThis.fetch;
    const calls: Array<{ action?: string; sessionKey?: string; tool?: string }> = [];

    globalThis.fetch = mock.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      calls.push(body);

      if (body.args?.action === "add") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { id: "job-1" } }),
        };
      }

      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { jobs: [] } }),
      };
    }) as any;

    try {
      await mod.createAgentCronJob({
        name: "test/session-key",
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
        agentId: "main",
        payload: { kind: "agentTurn", message: "ping" },
        enabled: true,
      });
      await mod.checkCronToolAvailable();
      await mod.listCronJobs();
      await mod.deleteCronJob("job-1");
    } finally {
      globalThis.fetch = originalFetch;
    }

    const cronCalls = calls.filter((call) => call.tool === "cron");
    assert.equal(cronCalls.length, 4, "expected four cron HTTP calls");

    for (const call of cronCalls) {
      assert.equal(
        call.sessionKey,
        "agent:main:main",
        `unexpected sessionKey for action ${call.action}`,
      );
    }
  });
});
