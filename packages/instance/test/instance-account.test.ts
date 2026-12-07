import { describe, expect, it } from "@effect/vitest";

import { unrelatedResources } from "../src/instance-account.js";

describe("unrelatedResources", () => {
  it("keeps only the stage's own Workers and secrets and the Alchemy state store", () => {
    expect(
      unrelatedResources("scwrap-instance-team", {
        secrets: [
          "AlchemyStateStoreToken",
          "AlchemyStateStoreEncryptionKey",
          "scwrap-instance-team-traces-token",
          "scwrap-instance-other-traces-token",
          "AlchemyStateStoreToken_alchemy_state_store_eselsohr_production",
          "tanto-ai_openai_default",
        ],
        workers: [
          "alchemy-state-store",
          "scwrap-instance-team",
          "scwrap-instance-team-controller",
          "scwrap-instance-teammate",
          "scwrap-instance-other-controller",
          "eselsohr-server-production",
        ],
      })
    ).toStrictEqual({
      secrets: [
        "scwrap-instance-other-traces-token",
        "AlchemyStateStoreToken_alchemy_state_store_eselsohr_production",
        "tanto-ai_openai_default",
      ],
      workers: [
        "scwrap-instance-teammate",
        "scwrap-instance-other-controller",
        "eselsohr-server-production",
      ],
    });
  });
});
