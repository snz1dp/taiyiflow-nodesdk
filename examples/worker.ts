import { createJsonLogger, runWorker } from "taiyiflow-sdk";

// 运行：taiyiflow-worker --config deploy/worker.yml
// 等价的编程方式如下；配置文件只引用环境变量名称，不写入密钥。
const configPath = process.env["TAIYIFLOW_WORKER_CONFIG"] ?? "worker.yml";

await runWorker(configPath, {
  logger: createJsonLogger(process.env["LOG_LEVEL"] ?? "INFO"),
});
