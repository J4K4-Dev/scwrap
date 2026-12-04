import type { Schema } from "effect";

interface InstanceTraceSecret {
  readonly storeId: string;
  readonly secretName: string;
}

export interface InstanceTraceTarget {
  readonly url: string;
  readonly headers: InstanceTraceSecret | null;
  readonly link: string | null;
  readonly protocol: "http/json" | "http/protobuf";
  readonly token: InstanceTraceSecret | null;
}

const secretBinding = (name: string, secret: InstanceTraceSecret | null) =>
  secret === null
    ? []
    : [
        {
          name,
          secret_name: secret.secretName,
          store_id: secret.storeId,
          type: "secrets_store_secret",
        },
      ];

const traceBindings = (traces: InstanceTraceTarget | null) =>
  traces === null
    ? []
    : [
        { name: "TRACES_URL", text: traces.url, type: "plain_text" },
        ...(traces.link === null
          ? []
          : [{ name: "TRACES_LINK", text: traces.link, type: "plain_text" }]),
        ...(traces.protocol === "http/json"
          ? []
          : [
              {
                name: "TRACES_PROTOCOL",
                text: traces.protocol,
                type: "plain_text",
              },
            ]),
        ...secretBinding("TRACES_HEADERS", traces.headers),
        ...secretBinding("TRACES_TOKEN", traces.token),
      ];

export const instanceMetadata = (options: {
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly resultRetentionDays: number;
  readonly instanceUrl: string;
  readonly redirectOrigin: string;
  readonly browserOrigins: string;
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
      ...(options.browserOrigins === ""
        ? []
        : [
            {
              name: "BROWSER_ORIGINS",
              text: options.browserOrigins,
              type: "plain_text",
            },
          ]),
      { name: "INSTANCE_URL", text: options.instanceUrl, type: "plain_text" },
      ...(options.redirectOrigin === ""
        ? []
        : [
            {
              name: "REDIRECT_ORIGIN",
              text: options.redirectOrigin,
              type: "plain_text",
            },
          ]),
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
