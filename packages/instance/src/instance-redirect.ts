import { Config, Effect, Option, Schema } from "effect";

class InstanceRedirectInvalid extends Schema.TaggedError<InstanceRedirectInvalid>()(
  "InstanceRedirectInvalid",
  { variable: Schema.String }
) {
  override get message() {
    return `${this.variable} must be an HTTPS origin without a path, query or credentials, or unset`;
  }
}

export const instanceRedirectOrigin = Effect.fn("InstanceRedirect.origin")(
  function* instanceRedirectOrigin(variable: string) {
    const value = yield* Config.option(Config.String(variable));

    if (Option.isNone(value) || value.value.trim() === "") {
      return "";
    }

    const url = URL.parse(value.value.trim());

    if (url?.protocol !== "https:" || `${url.origin}/` !== url.href) {
      return yield* new InstanceRedirectInvalid({ variable });
    }

    return url.origin;
  }
);
