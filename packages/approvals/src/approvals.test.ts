import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CreateEmployeeSchema, ExternalActionRequestSchema } from "@covenant-hq/core";
import { memoryStore } from "@covenant-hq/db";
import { actionHash, ApprovalError, authorize, Broker, decide, isEgressAllowed, NO_EXECUTOR_RESOLUTION, policyForTool } from "./index.js";

function setup() {
  const store = memoryStore();
  const c = store.createCompany({ slug: "lumen", name: "Lumen", mission: "", limitPolicy: { windowShare: 0.7, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000 } });
  const repo = store.forCompany(c.id);
  const sari = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Sari", role: "Media buyer", persona: { voice: "", values: "", dont: "" }, sprite: { shirt: "#ae3ec9", hair: "#121212", skin: "#d9a273" } }));
  return { store, repo, sari, broker: new Broker({ dataDir: mkdtempSync(join(tmpdir(), "chq-apr-")) }) };
}
const owner = { type: "human" as const, id: "owner" };

describe("policy (vendored)", () => {
  it("denies unknown categories and raw shell; external categories require approval", () => {
    expect(authorize("WHATEVER").outcome).toBe("deny");
    expect(authorize("RUN_COMMAND").outcome).toBe("deny");
    for (const c of ["DEPLOY", "PAYMENT", "NETWORK_WRITE", "EXTERNAL_MESSAGE"]) expect(authorize(c).outcome).toBe("requires_approval");
  });
  it("a sandboxed category is allowed for its one tool and nothing else", () => {
    expect(authorize("WRITE_WORKSPACE").outcome).toBe("deny");
    expect(authorize("READ_LOCAL_PROJECT").outcome).toBe("deny");
    expect(authorize("WRITE_WORKSPACE", policyForTool("workspace.write", "WRITE_WORKSPACE")).outcome).toBe("allow");
    expect(authorize("WRITE_WORKSPACE", policyForTool("workspace.other", "WRITE_WORKSPACE")).outcome).toBe("deny");
    expect(authorize("RUN_COMMAND", policyForTool("workspace.write", "RUN_COMMAND")).outcome).toBe("deny");
    expect(authorize("WRITE_WORKSPACE", policyForTool("__proto__", "WRITE_WORKSPACE")).outcome).toBe("deny");
  });
  it("egress is default-deny", () => {
    expect(isEgressAllowed("graph.facebook.com")).toBe(false);
    expect(isEgressAllowed("api.openai.com")).toBe(false);
  });
  it("action hash is canonical (key order independent) and binds every field", () => {
    const a = { companyId: "c", employeeId: "e", action: "publish_ads", category: "DEPLOY", target: "", args: { a: 1, b: 2 } };
    expect(actionHash(a)).toBe(actionHash({ ...a, args: { b: 2, a: 1 } }));
    expect(actionHash(a)).not.toBe(actionHash({ ...a, args: { a: 1, b: 3 } }));
  });
});

describe("external actions without an executor", () => {
  it.each(["publish_ads", "spend_budget"] as const)("%s only creates a pending approval; approving records that nothing ran", async (action) => {
    const { store, repo, sari, broker } = setup();
    const appr = broker.requestExternalAction(repo, ExternalActionRequestSchema.parse({ employeeId: sari.id, action, args: { budget: 1000 } }), { type: "agent", id: sari.id });
    expect(appr).toMatchObject({ status: "pending", kind: "external_action" });
    expect(repo.getEmployee(sari.id)!.status).toBe("waiting_for_owner");
    const decided = await broker.decide(repo, appr.id, "approve", null, owner);
    expect(decided).toMatchObject({ status: "approved", resolution: NO_EXECUTOR_RESOLUTION });
    expect(repo.getEmployee(sari.id)!.status).toBe("idle");
    const evs = store.listEvents({ companyId: repo.companyId, limit: 1000 });
    expect(evs.find((e) => e.type === "external_action.simulated")?.data.executed).toBe(false);
    expect(evs.some((e) => e.type === "external_action.executed")).toBe(false);
  });

  it("approvals are single-use and human-only", async () => {
    const { repo, sari, broker } = setup();
    const appr = broker.requestExternalAction(repo, ExternalActionRequestSchema.parse({ employeeId: sari.id, action: "spend_budget" }), { type: "agent", id: sari.id });
    await expect(broker.decide(repo, appr.id, "approve", null, { type: "agent", id: sari.id })).rejects.toThrow(ApprovalError);
    await broker.decide(repo, appr.id, "reject", "no", owner);
    await expect(broker.decide(repo, appr.id, "approve", null, owner)).rejects.toThrow(/already rejected/);
  });

  it("the plain decide() cannot approve an external action, so it cannot skip the receipt", () => {
    const { repo, sari, broker } = setup();
    const appr = broker.requestExternalAction(repo, ExternalActionRequestSchema.parse({ employeeId: sari.id, action: "post_social" }), { type: "agent", id: sari.id });
    expect(() => decide(repo, appr.id, "approve", null, owner)).toThrow(/through the broker/);
    expect(repo.getApproval(appr.id)!.status).toBe("pending");
  });
});
