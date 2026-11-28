import { Runtime, Schema } from "effect";

export class CommandExited extends Schema.TaggedError<CommandExited>()(
  "CommandExited",
  { code: Schema.Int }
) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}
