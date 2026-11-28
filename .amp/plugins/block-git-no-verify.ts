import type { PluginAPI } from "@ampcode/plugin";

import { applyCommandPolicy } from "../../scripts/vcs-command-policy.js";

export const description =
  "Rejects git commands that bypass hooks with --no-verify, so the lefthook fence cannot be skipped.";

export default function blockGitNoVerify(amp: PluginAPI) {
  amp.on("tool.call", (event) => {
    const shell = amp.helpers.shellCommandFromToolCall(event);

    if (shell === null) {
      return { action: "allow" };
    }

    const policy = applyCommandPolicy(shell.command);

    return policy.action === "block"
      ? { action: "reject-and-continue", message: policy.reason }
      : { action: "allow" };
  });
}
