import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Match, Ref, Schema } from "effect";

import {
  CaptchaUnreadable,
  TextCaptcha,
  TextCaptchaSolver,
  firstConfident,
} from "../src/index.js";

const Hundredths = Schema.Int.check(
  Schema.isBetween({ maximum: 100, minimum: 0 })
);

const Outcome = Schema.Union([
  Schema.TaggedStruct("Unreadable", {}),
  Schema.TaggedStruct("Reading", { confidence: Hundredths }),
]);

const Stage = Schema.Struct({ minimum: Hundredths, outcome: Outcome });

type StageType = typeof Stage.Type;

const captcha = new TextCaptcha({
  image: new Uint8Array([0xff, 0xd8]),
  length: 4,
  mediaType: "image/jpeg",
});

const scripted = (
  index: number,
  stage: StageType,
  calls: Ref.Ref<readonly number[]>
) =>
  TextCaptchaSolver.of({
    read: () =>
      Effect.andThen(
        Ref.update(calls, (seen) => [...seen, index]),
        Match.valueTags(stage.outcome, {
          Reading: ({ confidence }) =>
            Effect.succeed({
              confidence: confidence / 100,
              solver: `stage-${index}`,
              text: `TXT${index}`,
            }),
          Unreadable: () =>
            Effect.fail(
              new CaptchaUnreadable({
                reason: "smudged",
                solver: `stage-${index}`,
              })
            ),
        })
      ),
  });

const expected = (stages: readonly StageType[]) => {
  let fallback: string | null = null;

  for (const [index, { minimum, outcome }] of stages.entries()) {
    const confidence = Match.valueTags(outcome, {
      Reading: (reading) => reading.confidence,
      Unreadable: () => null,
    });

    if (confidence !== null && confidence >= minimum) {
      return { calls: index + 1, result: `stage-${index}` };
    }

    if (confidence !== null) {
      fallback = `stage-${index}`;
    }
  }

  return { calls: stages.length, result: fallback ?? "CaptchaUnreadable" };
};

describe("firstConfident", () => {
  it.effect.prop(
    "answers with the first confident reading, else the last reading, and asks later solvers only when needed",
    {
      head: Arbitrary.schema(Stage),
      tail: Arbitrary.array(Arbitrary.schema(Stage), { maxLength: 3 }),
    },
    ({ head, tail }) =>
      Effect.gen(function* fallbackOrder() {
        const calls = yield* Ref.make<readonly number[]>([]);
        const stages = [head, ...tail];

        const toStage = (stage: StageType, index: number) => ({
          minimumConfidence: stage.minimum / 100,
          solver: scripted(index, stage, calls),
        });

        const result = yield* firstConfident([
          toStage(head, 0),
          ...tail.map((stage, index) => toStage(stage, index + 1)),
        ])
          .read(captcha)
          .pipe(
            Effect.match({
              onFailure: (failure) => failure._tag,
              onSuccess: (reading) => reading.solver,
            })
          );

        const model = expected(stages);

        expect(result).toBe(model.result);
        expect(yield* Ref.get(calls)).toStrictEqual(
          Array.from({ length: model.calls }, (_, index) => index)
        );
      })
  );
});
