// Port of Python tests/integration/test_worker_lifecycle.py (plan 8.3 #7). Needs
// TAIYIFLOW_IT_WORKER_ID; the token exchange also needs TAIYIFLOW_IT_PERSISTENT_TOKEN and accepts
// TAIYIFLOW_IT_PERSISTENT_DEVICE_ID (default it-device).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  Ability,
  ApprovalChannel,
  DigitalWorker,
  EncryptedFileCredentialStore,
  PermissionDecision,
  PermissionPolicy,
  TaiyiAgent,
  ToolCall,
  ToolExecutionError,
  WorkerApprovalHook,
  WorkerAuth,
  WorkerIdentity,
  type ApprovalAudit,
  type DigitalWorkerInit,
} from "../../src/index.js";
import {
  buildAgentOptions,
  createWorkspace,
  removeWorkspace,
  settings,
  workerSettings,
} from "./support/agent.js";
import { describeIntegration, envValue, hasEnv, requiredEnv } from "./support/env.js";

const PERSISTENT_VARIABLES = ["TAIYIFLOW_IT_PERSISTENT_TOKEN", "TAIYIFLOW_IT_WORKER_ID"] as const;

class AuditTrail implements ApprovalAudit {
  readonly records: { sessionId: string; callId: string; decision: PermissionDecision }[] = [];

  record(sessionId: string, toolCall: ToolCall, decision: PermissionDecision): void {
    this.records.push({ sessionId, callId: toolCall.id, decision });
  }
}

describeIntegration("8.3 #7 worker lifecycle", () => {
  let workspace: string;
  let stateDir: string;
  const workers: DigitalWorker[] = [];
  const agents: TaiyiAgent[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
    stateDir = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.close()));
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(stateDir);
    removeWorkspace(workspace);
  });

  function workerId(): string {
    return requiredEnv("TAIYIFLOW_IT_WORKER_ID");
  }

  function createWorker(
    auth: WorkerAuth,
    baseUrl: string = workerSettings().baseUrl,
  ): DigitalWorker {
    const init: DigitalWorkerInit = {
      baseUrl,
      auth,
      authBaseUrl: workerSettings().authBaseUrl,
      workspace,
      identity: new WorkerIdentity(workerId(), "taiyiflow-it-worker"),
      abilities: [Ability.files()],
      identityValidator: { validate: () => undefined },
      stateDir,
      enableBuiltinTools: false,
    };
    const worker = new DigitalWorker(init);
    workers.push(worker);
    return worker;
  }

  it.runIf(hasEnv("TAIYIFLOW_IT_WORKER_ID"))(
    "declared identity connects and a restart with the same state directory recovers",
    async () => {
      const auth = WorkerAuth.apiKey(workerSettings().apiKey);
      const worker = createWorker(auth);
      await worker.start();
      expect(worker.isConnected).toBe(true);
      expect(worker.identity?.workerId).toBe(workerId());
      expect((worker.resolvedClientId ?? "").length).toBeGreaterThan(0);
      expect(auth.generation).toBe(0);

      await worker.close();
      const restarted = createWorker(WorkerAuth.apiKey(workerSettings().apiKey));
      await restarted.start();
      expect(restarted.isConnected).toBe(true);
    },
  );

  it.runIf(hasEnv(...PERSISTENT_VARIABLES))(
    "persistent token exchange happens at most twice",
    async () => {
      const token = requiredEnv("TAIYIFLOW_IT_PERSISTENT_TOKEN");
      const deviceId = envValue("TAIYIFLOW_IT_PERSISTENT_DEVICE_ID") ?? "it-device";
      const credentialFile = path.join(stateDir, "credentials.enc");
      const store = new EncryptedFileCredentialStore(
        credentialFile,
        path.join(stateDir, "credential.key"),
        { workspace },
      );
      const auth = WorkerAuth.persistentToken(token, deviceId, store);
      const worker = createWorker(auth, settings().baseUrl);
      await worker.start();
      expect(worker.isConnected).toBe(true);

      expect(auth.generation).toBeGreaterThanOrEqual(1);
      expect(auth.generation).toBeLessThanOrEqual(2);
      const stored = store.load();
      expect(stored !== undefined && stored.accessToken.length > 0).toBe(true);
      expect(readFileSync(credentialFile).toString("latin1").includes(token)).toBe(false);
    },
  );

  it.runIf(hasEnv("TAIYIFLOW_IT_WORKER_ID"))("uploads an artifact", async () => {
    const artifact = path.join(workspace, "artifact.txt");
    writeFileSync(artifact, "taiyiflow it artifact\n", "utf8");
    const agent = new TaiyiAgent(buildAgentOptions(workspace));
    agents.push(agent);
    const sessionId = agent.createSession().sessionId;
    const flowId = agent.options.flowId ?? "";
    const worker = createWorker(WorkerAuth.apiKey(workerSettings().apiKey));
    await worker.start();

    const uploaded = await worker.uploadArtifact(flowId, sessionId, artifact);

    expect(uploaded.flowId).toBe(flowId);
    expect(uploaded.filePath.length).toBeGreaterThan(0);
  });

  it("local approval requires and records the platform audit", async () => {
    const call = ToolCall.fromWire({
      id: "call-audit",
      name: "write_file",
      arguments: { path: "a.txt" },
    });
    const allow = { onPermission: () => PermissionDecision.ALLOW };
    const unaudited = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.LOCAL, {
      approvalHandler: allow,
    });
    await expect(unaudited.evaluate("session-audit", call)).rejects.toBeInstanceOf(
      ToolExecutionError,
    );

    const audit = new AuditTrail();
    const audited = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.LOCAL, {
      approvalHandler: allow,
      approvalAudit: audit,
    });

    const result = await audited.evaluate("session-audit", call);

    expect(result.decision).toBe(PermissionDecision.ALLOW);
    expect(audit.records).toEqual([
      { sessionId: "session-audit", callId: "call-audit", decision: PermissionDecision.ALLOW },
    ]);
  });
});
