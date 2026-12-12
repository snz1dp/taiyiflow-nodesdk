import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  Ability,
  DigitalWorker,
  WorkerAuth,
  WorkerIdentity,
  type ProgressReporter,
  type TaskDispatch,
  type WorkerIdentityValidator,
  type WorkerTaskHandler,
} from "taiyiflow-sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

/** 自定义 task handler：接管该 Worker 收到的全部任务，返回值作为任务结果回报平台。 */
class EchoHandler implements WorkerTaskHandler {
  async execute(task: TaskDispatch, progress: ProgressReporter) {
    await progress({ stage: "received" });
    return { task_id: task.taskId, input_value: task.inputValue, handled: true };
  }
}

/** 身份治理由使用方负责：这里只接受与环境变量一致的 workerId。 */
class ConfiguredIdentityOnly implements WorkerIdentityValidator {
  constructor(private readonly workerId: string) {}

  validate(identity: WorkerIdentity): void {
    if (identity.workerId !== this.workerId) {
      throw new Error("Worker identity does not match TAIYIFLOW_WORKER_ID");
    }
  }
}

const workerId = required("TAIYIFLOW_WORKER_ID");
const here = path.dirname(fileURLToPath(import.meta.url));
const worker = new DigitalWorker({
  baseUrl: required("TAIYIFLOW_BASE_URL"),
  auth: WorkerAuth.apiKey(required("TAIYIFLOW_API_KEY")),
  workspace: process.env["TAIYIFLOW_WORKSPACE"] ?? path.join(here, "workspace"),
  identity: new WorkerIdentity(workerId, "taiyiflow-echo-worker"),
  abilities: [Ability.files()],
  identityValidator: new ConfiguredIdentityOnly(workerId),
  stateDir: process.env["TAIYIFLOW_WORKER_STATE_DIR"],
  taskHandler: new EchoHandler(),
});

async function stop(): Promise<void> {
  await worker.close();
  process.exitCode = 0;
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());

await worker.start();
// Worker 已连接并等待平台任务；Ctrl+C 退出。
await worker.wait();
