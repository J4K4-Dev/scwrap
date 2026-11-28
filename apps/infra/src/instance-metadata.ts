import type { Schema } from "effect";

export const instanceMetadata = (options: {
  readonly accountId: string;
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly instanceUrl: string;
  readonly runTokenDigest: string;
  readonly runTokens: string;
  readonly traces: {
    readonly dataset: string;
    readonly url: string;
    readonly storeId: string;
    readonly secretName: string;
  };
  readonly browserRun: {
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
      {
        name: "BROWSER_RUN_ACCOUNT_ID",
        text: options.accountId,
        type: "plain_text",
      },
      {
        name: "BROWSER_RUN_TOKEN",
        secret_name: options.browserRun.secretName,
        store_id: options.browserRun.storeId,
        type: "secrets_store_secret",
      },
    ],
    compatibility_date: "2026-11-12",
    compatibility_flags: ["nodejs_compat"],
    containers: [{ class_name: "Runner" }],
    keep_bindings: ["secret_text"],
    main_module: "main.mjs",
    observability: { enabled: true },
  }) satisfies Readonly<Record<string, Schema.Json>>;
