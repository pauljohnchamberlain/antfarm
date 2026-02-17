import { afterEach, describe, expect, it } from "vitest";
import { createAgentCronJob } from "../src/installer/gateway-api.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeJob() {
  return {
    name: "antfarm/feature-dev/developer",
    schedule: { kind: "every" as const, everyMs: 300_000, anchorMs: 0 },
    sessionTarget: "isolated",
    agentId: "feature-dev/developer",
    payload: { kind: "agentTurn", message: "test" },
    enabled: true,
  };
}

describe("createAgentCronJob delivery hardening", () => {
  it("forces delivery.mode=none in HTTP payload", async () => {
    let body: any;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return new Response(JSON.stringify({ ok: true, result: { id: "job-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const res = await createAgentCronJob(makeJob());
    expect(res.ok).toBe(true);
    expect(body?.args?.job?.delivery?.mode).toBe("none");
  });

  it("returns actionable error on unsupported channel response", async () => {
    globalThis.fetch = (async () => {
      return new Response("Unsupported channel: whatsapp", { status: 500 });
    }) as typeof globalThis.fetch;

    const res = await createAgentCronJob(makeJob());
    expect(res.ok).toBe(false);
    expect(res.error).toContain("supported announce channel");
    expect(res.error).toContain("delivery.mode=none");
  });
});
