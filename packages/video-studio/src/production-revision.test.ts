import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProductionClient, renderServiceProject } from "./production-client.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function batch(size: number, scenario: "ok" | "drift" | "legacy" | "budget" | "prior" | "unknown" | "malformed") {
  const calls = { list: 0, revision: 0, estimate: 0, g8: 0, qualify: 0, submit: 0 };
  const shots = Array.from({ length: size }, (_, i) => ({ shotId: "S" + i, durationSec: 5, prompt: "合成夹具" + i,
    fields: { action: "落叶随波起伏。" }, promptSha256: sha("合成夹具" + i) }));
  const identity = { projectId: "P", sourceStageRunId: "A", sourceAttempt: 1, promptsSha256: sha(JSON.stringify(shots)),
    ...(scenario === "legacy" ? {} : { sourceRevision: sha("bound-revision") }) };
  const response = (data: unknown) => Response.json({ result: { data } });
  const client = new ProductionClient({ api: "http://127.0.0.1", token: randomUUID(),
    fetchImpl: async (url, init) => {
      const request = new URL(String(url));
      const payload = JSON.parse(String(init?.body ?? request.searchParams.get("input")));
      switch (request.pathname.split(".").at(-1)) {
        case "shots": calls.list++; return response({ ...identity, shots });
        case "sourceRevision": {
          calls.revision++;
          expect(init?.method).toBe("GET");
          expect(payload).toEqual({ projectId: "P" });
          return response(scenario === "malformed" ? {} : scenario === "drift" ? { ...identity, sourceRevision: sha("other-order") } : identity);
        }
        case "estimate": calls.estimate++; return response({ allowed: true, estimate: { cny: 0.01 } });
        case "g8Status":
          calls.g8++;
          return response({ contract: { modelId: "happywan" },
            ticket: scenario === "prior" ? { shotId: payload.shotId, status: "outcome_unknown" } : null });
        case "qualifyShot": {
          calls.qualify++;
          const shot = shots.find(item => item.shotId === payload.shotId)!;
          return response({ ...payload, qualificationId: "q" + shot.shotId, qualificationToken: "test-" + shot.shotId,
            promptSha256: shot.promptSha256, scriptId: "script" + shot.shotId, scriptVersion: 1, requestHash: sha(shot.shotId),
            payloadHash: sha("body" + shot.shotId), expiresAt: new Date(Date.now() + 60000).toISOString() });
        }
        case "submit": {
          calls.submit++;
          if (scenario === "unknown") throw new Error("simulated lost receipt");
          const id = payload.qualificationToken.slice(5);
          return response({ jobId: "job" + id, taskId: "task" + id, mock: false, durationSec: 5 });
        }
        case "poll": return response({});
        case "jobs": return response(shots.map(({ shotId: id }) => ({ id: "job" + id, project_id: "P", script_id: "script" + id,
          script_version: 1, task_id: "task" + id, mock: false, status: "done", asset_id: "asset" + id, local_path: "test/" + id + ".mp4" })));
        default: throw new Error("unexpected request");
      }
    } });
  return { calls, result: renderServiceProject({ client, modelId: "happywan", projectId: "P",
    maxEstimatedCny: scenario === "budget" ? 0 : 1, pollRounds: 1, pollIntervalMs: 0 }) };
}

describe("authenticated pre-submit revision checks", () => {
  it.each([1, 5, 20, 100])("%i shots keep per-shot approvals and checks with one full list", async size => {
    const { result, calls } = batch(size, "ok");
    expect((await result).status).toBe("done");
    expect(calls).toEqual({ list: 1, revision: size, estimate: size, g8: size, qualify: size, submit: size });
  });
  it("retains full comparison on older services", async () => {
    const { result, calls } = batch(5, "legacy");
    expect((await result).status).toBe("done");
    expect(calls).toEqual({ list: 6, revision: 0, estimate: 5, g8: 5, qualify: 5, submit: 5 });
  });
  it.each(["malformed", "drift"] as const)("does not downgrade after %s revision", async scenario => {
    const { result, calls } = batch(5, scenario);
    const completed = await result;
    expect(completed.shots[0]?.error).toContain("SOURCE_CHANGED");
    expect(calls).toMatchObject({ list: 1, revision: 1, qualify: 1, submit: 0 });
  });
  it.each(["budget", "prior"] as const)("blocks %s before qualification", async scenario => {
    const { result, calls } = batch(5, scenario);
    await expect(result).rejects.toThrow(scenario === "budget" ? "BUDGET_EXCEEDED" : "G8_CONTINUATION_REQUIRED");
    expect(calls).toMatchObject({ list: 1, revision: 0, qualify: 0, submit: 0 });
  });
  it("stops after one unknown submission without re-dispatch", async () => {
    const { result, calls } = batch(5, "unknown");
    expect((await result).shots[0]?.status).toBe("unknown");
    expect(calls).toMatchObject({ list: 1, revision: 1, qualify: 1, submit: 1 });
  });
});
