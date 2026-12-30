const GIT_COMMAND = /(?:^|[\s;&|()])(?:[^\s;&|()]*\/)?git(?=$|[\s;&|()])/mu;

const NO_VERIFY = /--no-verify(?=$|[\s;&|()])/mu;

export const HOOK_BYPASS_REASON =
  "Blocked hook bypass. Do not use --no-verify. Fix the hook failure, or ask before changing the hook policy.";

/** @typedef {{ action: "allow" } | { action: "block"; reason: string }} CommandPolicyResult */

/**
 * @param {string} command
 * @returns {CommandPolicyResult}
 */
export const applyCommandPolicy = (command) => {
  if (GIT_COMMAND.test(command) && NO_VERIFY.test(command)) {
    return { action: "block", reason: HOOK_BYPASS_REASON };
  }

  return { action: "allow" };
};
