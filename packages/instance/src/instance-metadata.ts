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

export interface CaptchaTarget {
  readonly id: string;
  readonly settings: {
    readonly CLOUDFLARE_ACCOUNT_ID: string;
    readonly SCWRAP_CAPTCHA_GATEWAY_ID: string;
  };
}

export const instanceMetadata = (options: {
  readonly captchaTarget?: CaptchaTarget;
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly resultRetentionDays: number;
  readonly instanceUrl: string;
  readonly redirectOrigin: string;
  readonly browserOrigins: string;
  readonly adminTokenDigest: string;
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
        name: "ADMIN_TOKEN_SHA256",
        text: options.adminTokenDigest,
        type: "plain_text",
      },
      {
        name: "RESULT_RETENTION_DAYS",
        text: String(options.resultRetentionDays),
        type: "plain_text",
      },
      ...(options.captchaTarget === undefined
        ? []
        : [
            {
              name: "CAPTCHA_TARGET",
              text: JSON.stringify(options.captchaTarget),
              type: "plain_text",
            },
          ]),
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
