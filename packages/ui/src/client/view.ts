// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import type { Html } from "@effect/ui/html";
import type { ResultRecord } from "@scwrap/client/protocol";
import { Option, Schema } from "effect";

const timeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

export const time = (millis: number | null | undefined) =>
  millis === null || millis === undefined
    ? "unknown"
    : timeFormat.format(millis);

export const duration = (record: typeof ResultRecord.Type) => {
  if (record.endedAt === null) {
    return "running";
  }

  const seconds = Math.max(
    0,
    Math.round((record.endedAt - record.startedAt) / 1000)
  );

  return seconds < 60
    ? `${seconds} s`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
};

export const short = (digest: string) => digest.slice(0, 8);

export const Status = <M>(h: Html.H<M>, status: string) =>
  h.span.class("status", status).children(status);

export const Release = <M>(h: Html.H<M>, revision: string, digest: string) =>
  h.span.children(
    revision,
    " ",
    h.span.class("mono muted").children(short(digest))
  );

const StoredFailure = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

const readFailure = Schema.decodeUnknownOption(StoredFailure);

export const failureOf = (record: typeof ResultRecord.Type) => {
  if (record.status !== "failed") {
    return null;
  }

  const fields = Option.getOrElse(
    readFailure(record.failure),
    (): typeof StoredFailure.Type => ({})
  );

  return {
    reason: fields.reason ?? record.error ?? "No reason recorded",
    tag: fields._tag ?? "Failed",
  };
};
