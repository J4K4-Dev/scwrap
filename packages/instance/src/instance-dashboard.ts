import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect, Option, Schema } from "effect";

class InstanceDashboardInvalid extends Schema.TaggedError<InstanceDashboardInvalid>()(
  "InstanceDashboardInvalid",
  { expected: Schema.String, variable: Schema.String }
) {
  override get message() {
    return `${this.variable} must be ${this.expected}, or unset`;
  }
}

export const instanceDashboard = Effect.fn("InstanceDashboard.worker")(
  function* instanceDashboard(variable: string, name: string) {
    const value = yield* Config.option(Config.String(variable));
    const setting = Option.getOrElse(value, () => "").trim();

    if (setting !== "" && setting !== "on" && setting !== "off") {
      return yield* new InstanceDashboardInvalid({
        expected: "on or off",
        variable,
      });
    }

    if (setting !== "on") {
      return null;
    }

    const worker = yield* Cloudflare.Worker("Dashboard", {
      compatibility: { date: "2026-11-12" },
      main: new URL(import.meta.resolve("@scwrap/ui/worker")).pathname,
      name,
      workersDev: false,
    });

    return worker.workerName;
  }
);

export const instanceBrowserOrigins = Effect.fn("InstanceDashboard.origins")(
  function* instanceBrowserOrigins(variable: string) {
    const value = yield* Config.option(Config.String(variable));

    if (Option.isNone(value) || value.value.trim() === "") {
      return "";
    }

    const invalid = new InstanceDashboardInvalid({
      expected:
        'a JSON list of HTTPS origins without a path, such as ["https://tools.example.com"]',
      variable,
    });

    const origins = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Array(Schema.String))
    )(value.value).pipe(Effect.mapError(() => invalid));

    const parsed = origins.map((origin) => URL.parse(origin));

    if (
      parsed.some(
        (url) => url?.protocol !== "https:" || `${url.origin}/` !== url.href
      )
    ) {
      return yield* invalid;
    }

    return JSON.stringify(
      [
        ...new Set(parsed.flatMap((url) => (url === null ? [] : [url.origin]))),
      ].toSorted()
    );
  }
);
