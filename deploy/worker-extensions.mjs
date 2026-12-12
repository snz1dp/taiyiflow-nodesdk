// Extensions referenced by deploy/worker.yml through `path#export`.
// Mount or copy this file to a read-only location such as /extensions.

/** 身份治理由使用方负责：这里只接受与环境变量一致的 workerId。 */
export const identityValidator = {
  validate(identity) {
    if (identity.workerId !== process.env["TAIYIFLOW_WORKER_ID"]) {
      throw new Error("Worker identity does not match TAIYIFLOW_WORKER_ID");
    }
  },
};

/** 自定义 task handler：接管该 Worker 收到的全部任务，返回值作为任务结果回报平台。 */
export class EchoHandler {
  async execute(task, progress) {
    await progress({ stage: "received" });
    return { task_id: task.taskId, input_value: task.inputValue, handled: true };
  }
}
