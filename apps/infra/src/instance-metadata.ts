import type { Schema } from "effect";

export const instanceMetadata = (options: {
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly instanceUrl: string;
  readonly grants: string;
  readonly runTokenDigest: string;
  readonly runTokens: string;
  readonly traces: {
    readonly dataset: string;
    readonly url: string;
    readonly storeId: string;
    readonly secretName: string;
  };
}) =>
  ({
    bindings: [
      {
        bucket_name: options.resultsBucketName,
        name: "RESULTS",
        type: "r2_bucket",
      },
      { bucket_name: options.bucketName, name: "ARTIFACTS", type: "r2_bucket" },
      {
        class_name: "Runner",
        name: "RUNNER",
        type: "durable_object_namespace",
      },
      {
        class_name: "ProxyRelay",
        name: "PROXY_RELAY",
        type: "durable_object_namespace",
      },
      { name: "GRANTS", text: options.grants, type: "plain_text" },
      { name: "INSTANCE_URL", text: options.instanceUrl, type: "plain_text" },
      {
        name: "RUN_TOKEN_SHA256",
        text: options.runTokenDigest,
        type: "plain_text",
      },
      { name: "RUN_TOKENS", text: options.runTokens, type: "plain_text" },
      { name: "TRACES_URL", text: options.traces.url, type: "plain_text" },
      {
        name: "TRACES_DATASET",
        text: options.traces.dataset,
        type: "plain_text",
      },
      {
        name: "TRACES_TOKEN",
        secret_name: options.traces.secretName,
        store_id: options.traces.storeId,
        type: "secrets_store_secret",
      },
      { name: "BROWSER", type: "browser" },
      { name: "LOADER", type: "worker_loader" },
    ],
    compatibility_date: "2026-11-12",
    compatibility_flags: ["nodejs_compat"],
    containers: [{ class_name: "Runner" }, { class_name: "ProxyRelay" }],
    keep_bindings: ["secret_text"],
    main_module: "main.mjs",
    observability: { enabled: true },
  }) satisfies Readonly<Record<string, Schema.Json>>;
