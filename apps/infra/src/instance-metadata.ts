import type { Schema } from "effect";

export interface InstanceTraceTarget {
  readonly dataset: string;
  readonly url: string;
  readonly headers: string;
  readonly link: string | null;
  readonly token: {
    readonly storeId: string;
    readonly secretName: string;
  } | null;
}

const traceBindings = (traces: InstanceTraceTarget | null) =>
  traces === null
    ? []
    : [
        { name: "TRACES_URL", text: traces.url, type: "plain_text" },
        { name: "TRACES_HEADERS", text: traces.headers, type: "plain_text" },
        { name: "TRACES_DATASET", text: traces.dataset, type: "plain_text" },
        ...(traces.link === null
          ? []
          : [{ name: "TRACES_LINK", text: traces.link, type: "plain_text" }]),
        ...(traces.token === null
          ? []
          : [
              {
                name: "TRACES_TOKEN",
                secret_name: traces.token.secretName,
                store_id: traces.token.storeId,
                type: "secrets_store_secret",
              },
            ]),
      ];

export const instanceMetadata = (options: {
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly resultRetentionDays: number;
  readonly instanceUrl: string;
  readonly grants: string;
  readonly runTokenDigest: string;
  readonly runTokens: string;
  readonly traces: InstanceTraceTarget | null;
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
      {
        name: "RESULT_RETENTION_DAYS",
        text: String(options.resultRetentionDays),
        type: "plain_text",
      },
      ...traceBindings(options.traces),
      { name: "BROWSER", type: "browser" },
      { name: "LOADER", type: "worker_loader" },
    ],
    compatibility_date: "2026-11-12",
    compatibility_flags: ["nodejs_compat"],
    containers: [{ class_name: "ProxyRelay" }],
    keep_bindings: ["secret_text"],
    main_module: "main.mjs",
    observability: { enabled: true },
  }) satisfies Readonly<Record<string, Schema.Json>>;
