import { Context, Effect, Schema } from "effect";
import { Decision, DecisionModel } from "effect/ai";

import { CaptchaUnreadable } from "./captcha-unreadable.js";
import type { TextCaptchaReadingType } from "./text-captcha-reading.js";
import type { TextCaptcha } from "./text-captcha.js";

export interface DecisionModelSolverOptions {
  readonly solver: string;
  readonly prepare?: (
    captcha: TextCaptcha
  ) => Effect.Effect<TextCaptcha, CaptchaUnreadable>;
}

const defaultAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const ordinalWords = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];

const ordinalOf = (index: number) => {
  const position = index + 1;
  const teens = position % 100 >= 11 && position % 100 <= 13;

  const suffix = teens
    ? "th"
    : (["th", "st", "nd", "rd"][position % 10] ?? "th");

  return ordinalWords[index] ?? `${position}${suffix}`;
};

const positionOf = (index: number, length: number) => {
  const ordinal = ordinalOf(index);

  if (length > 1 && index === 0) {
    return `${ordinal} (leftmost)`;
  }

  return length > 1 && index === length - 1
    ? `${ordinal} (rightmost)`
    : ordinal;
};

const positionKey = (index: number) => `c${index + 1}`;

const characterDecisions = (length: number, letters: readonly string[]) => {
  const criteria = Object.fromEntries(letters.map((letter) => [letter, null]));
  const characters = length === 1 ? "character" : "characters";

  return Decision.make({
    decisions: Object.fromEntries(
      Array.from({ length }, (_, index) => [
        positionKey(index),
        Decision.classify({
          criteria,
          instructions: `The image in captcha is a text captcha with exactly ${length} ${characters}, each one of ${letters.join("")}, read left to right and partly crossed by lines and dots. Which character is the ${positionOf(index, length)} character?`,
        }),
      ])
    ),
    input: Schema.Struct({ captcha: Decision.Image }),
  });
};

const readingFrom = (
  answers: Readonly<Record<string, Decision.ClassifyAnswer<string>>>,
  length: number,
  solver: string
): Effect.Effect<TextCaptchaReadingType, CaptchaUnreadable> => {
  const characters = Array.from(
    { length },
    (_, index) => answers[positionKey(index)]
  ).filter((answer) => answer !== undefined);

  return characters.length < length
    ? Effect.fail(
        new CaptchaUnreadable({
          reason: `the decision model answered ${characters.length} of ${length} characters`,
          solver,
        })
      )
    : Effect.succeed({
        confidence: Math.min(
          ...characters.map(
            ({ confidence, label, probabilities }) =>
              confidence ?? probabilities[label] ?? 0
          )
        ),
        solver,
        text: characters.map(({ label }) => label).join(""),
      });
};

export class TextCaptchaSolver extends Context.Service<
  TextCaptchaSolver,
  {
    readonly read: (
      captcha: TextCaptcha
    ) => Effect.Effect<TextCaptchaReadingType, CaptchaUnreadable>;
  }
>()("@scwrap/domain/TextCaptchaSolver") {
  static readonly fromDecisionModel = Effect.fnUntraced(
    function* fromDecisionModel(options: DecisionModelSolverOptions) {
      const model = yield* DecisionModel.DecisionModel;
      const { solver } = options;
      const prepare = options.prepare ?? Effect.succeed;

      return TextCaptchaSolver.of({
        read: Effect.fn("TextCaptchaSolver.fromDecisionModel")(function* read(
          captcha: TextCaptcha
        ) {
          if (captcha.length === undefined) {
            return yield* new CaptchaUnreadable({
              reason:
                "a decision model needs the captcha length to ask one question per character",
              solver,
            });
          }

          const letters = [...new Set(captcha.alphabet ?? defaultAlphabet)];

          if (letters.length < 2) {
            return yield* new CaptchaUnreadable({
              reason: `a decision model needs at least two distinct alphabet characters, got ${letters.length}`,
              solver,
            });
          }

          const prepared = yield* prepare(captcha);

          const response = yield* model
            .decide(characterDecisions(captcha.length, letters), {
              input: {
                captcha: {
                  data: prepared.image,
                  mediaType: prepared.mediaType,
                },
              },
            })
            .pipe(
              Effect.mapError(
                (failure) =>
                  new CaptchaUnreadable({ reason: failure.message, solver })
              )
            );

          const reading = yield* readingFrom(
            response.answers,
            captcha.length,
            solver
          );

          yield* Effect.annotateCurrentSpan({
            "captcha.confidence": reading.confidence,
            "captcha.solver": solver,
          });

          return reading;
        }),
      });
    }
  );
}

export interface ConfidenceStage {
  readonly solver: TextCaptchaSolver["Service"];
  readonly minimumConfidence: number;
}

const readThrough = (
  captcha: TextCaptcha,
  stages: readonly ConfidenceStage[],
  fallback: TextCaptchaReadingType | null,
  reasons: readonly string[]
): Effect.Effect<TextCaptchaReadingType, CaptchaUnreadable> => {
  const [stage, ...rest] = stages;

  if (stage === undefined) {
    return fallback === null
      ? Effect.fail(
          new CaptchaUnreadable({
            reason: reasons.join("; "),
            solver: "firstConfident",
          })
        )
      : Effect.succeed(fallback);
  }

  return stage.solver.read(captcha).pipe(
    Effect.matchEffect({
      onFailure: (failure) =>
        readThrough(captcha, rest, fallback, [
          ...reasons,
          `${failure.solver}: ${failure.reason}`,
        ]),
      onSuccess: (reading) =>
        reading.confidence >= stage.minimumConfidence
          ? Effect.succeed(reading)
          : readThrough(captcha, rest, reading, [
              ...reasons,
              `${reading.solver}: confidence ${reading.confidence} below ${stage.minimumConfidence}`,
            ]),
    })
  );
};

export const firstConfident = (
  stages: readonly [ConfidenceStage, ...ConfidenceStage[]]
) =>
  TextCaptchaSolver.of({
    read: Effect.fn("TextCaptchaSolver.firstConfident")(function* read(
      captcha: TextCaptcha
    ) {
      const reading = yield* readThrough(captcha, stages, null, []);

      yield* Effect.annotateCurrentSpan({
        "captcha.confidence": reading.confidence,
        "captcha.solver": reading.solver,
      });

      return reading;
    }),
  });
