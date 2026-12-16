/**
 * Worker subpath `taiyiflow-sdk/worker`. It exists so `worker.yml` can reference the built-in
 * identity validator by package name:
 *
 *   extensions:
 *     identity-validator: taiyiflow-sdk/worker#ConfiguredIdentityValidator
 *
 * The rest of the Worker API is exported from the package root.
 */
export { ConfiguredIdentityValidator, type WorkerIdentityValidator } from "./identity.js";
