// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Command } from "@effect/ui";
import { Effect } from "effect";

import { tokenKey } from "./app-message.js";

export class ForgetToken extends Command.Service<ForgetToken>()(
  "scwrap/ForgetToken",
  {}
) {
  static readonly layer = this.toLayer(() =>
    Effect.sync(() => {
      sessionStorage.removeItem(tokenKey);
    })
  );
}
