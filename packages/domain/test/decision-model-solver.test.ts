import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Match, Predicate, Schema } from "effect";
import { AiError, DecisionModel } from "effect/ai";

import {
  CaptchaUnreadable,
  TextCaptcha,
  TextCaptchaSolver,
} from "../src/index.js";

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const Alphabet = Schema.NullOr(
  Schema.Literals([
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "0123456789",
    "abcdefghjkmnpqrstuvwxyz23456789",
    "XO",
    "AABBA",
  ])
);

const Image = Schema.Array(between(0, 255)).check(Schema.isMaxLength(64));

const MediaType = Schema.Literals(["image/jpeg", "image/png"]);

const Pick = Schema.Struct({
  basisPoints: between(1, 10_000),
  index: between(0, 999),
  reported: Schema.Boolean,
});

const Fault = Schema.Union([
  Schema.TaggedStruct("Refused", {}),
  Schema.TaggedStruct("Unlisted", {}),
  Schema.TaggedStruct("Unanswered", {}),
  Schema.TaggedStruct("Overconfident", {}),
]);

const Unanswerable = Schema.Union([
  Schema.TaggedStruct("UnknownLength", {}),
  Schema.TaggedStruct("OneLetter", { letter: Schema.Literals(["A", "7"]) }),
  Schema.TaggedStruct("Unprepared", {}),
]);

type Answer = DecisionModel.ProviderClassifyAnswer;

const lettersOf = (alphabet: string | null) => [
  ...new Set(alphabet ?? "ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
];

const captchaOf = (
  image: readonly number[],
  mediaType: typeof MediaType.Type,
  length: number | null,
  alphabet: string | null
) => {
  const base = { image: Uint8Array.from(image), mediaType };
  const sized = length === null ? base : { ...base, length };

  return new TextCaptcha(alphabet === null ? sized : { ...sized, alphabet });
};

const answerOf = (
  letters: readonly string[],
  label: string,
  probability: number,
  confidence?: number
): Answer => {
  const rest = (1 - probability) / (letters.length - 1);

  return {
    // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- DecisionModel.ProviderClassifyAnswer is a plain interface with no constructor.
    _tag: "Classify",
    label,
    probabilities: Object.fromEntries(
      letters.map((letter) => [letter, letter === label ? probability : rest])
    ),
    ...(confidence === undefined ? undefined : { confidence }),
  };
};

const keyed = (answers: readonly Answer[]) =>
  Object.fromEntries(answers.map((answer, index) => [`c${index + 1}`, answer]));

const modelAnswering = (
  reply: (
    options: DecisionModel.ProviderOptions
  ) => Effect.Effect<Readonly<Record<string, Answer>>, AiError.AiError>,
  asked: DecisionModel.ProviderOptions[]
) =>
  Layer.effect(
    DecisionModel.DecisionModel,
    DecisionModel.make({
      decide: (options) => {
        asked.push(options);

        return Effect.map(reply(options), (answers) => ({
          answers,
          usage: { inputTokens: undefined, outputTokens: undefined },
        }));
      },
      probabilityPrecision: 4,
      supportsImages: true,
    })
  );

const readWith = (
  model: Layer.Layer<DecisionModel.DecisionModel>,
  captcha: TextCaptcha,
  prepare?: (
    captcha: TextCaptcha
  ) => Effect.Effect<TextCaptcha, CaptchaUnreadable>
) =>
  Effect.gen(function* read() {
    const solver = yield* TextCaptchaSolver.fromDecisionModel(
      prepare === undefined ? { solver: "clef" } : { prepare, solver: "clef" }
    );

    return yield* solver.read(captcha);
  }).pipe(Effect.provide(model));

const refused = AiError.make({
  method: "decide",
  module: "Test",
  reason: new AiError.InvalidRequestError({ description: "refused" }),
});

describe("TextCaptchaSolver.fromDecisionModel", () => {
  it.effect.prop(
    "asks one classification per character, offering the alphabet, with the prepared captcha as the image",
    {
      alphabet: Alphabet,
      image: Image,
      length: between(1, 12),
      mediaType: MediaType,
    },
    ({ alphabet, image, length, mediaType }) =>
      Effect.gen(function* requestContract() {
        const asked: DecisionModel.ProviderOptions[] = [];
        const letters = lettersOf(alphabet);
        const prepared = [...image, 7];

        yield* readWith(
          modelAnswering(
            () =>
              Effect.succeed(
                keyed(
                  Array.from({ length }, () =>
                    answerOf(letters, letters[0] ?? "", 1)
                  )
                )
              ),
            asked
          ),
          captchaOf(image, mediaType, length, alphabet),
          () =>
            Effect.succeed(captchaOf(prepared, "image/png", length, alphabet))
        );

        expect(asked).toHaveLength(1);

        const [request] = asked;
        const decisions = Object.entries(request?.decisions ?? {});

        expect(
          request?.images?.map((sent) => ({
            image: sent.image,
            path: sent.path,
          }))
        ).toStrictEqual([
          {
            image: {
              data: Buffer.from(prepared).toString("base64"),
              mediaType: "image/png",
            },
            path: ["captcha"],
          },
        ]);

        expect(decisions.map(([key]) => key)).toStrictEqual(
          Array.from({ length }, (_, index) => `c${index + 1}`)
        );

        for (const [, decision] of decisions) {
          expect(decision._tag).toBe("Classify");

          expect(
            Predicate.isTagged(decision, "Classify")
              ? Object.keys(decision.criteria).toSorted()
              : []
          ).toStrictEqual(letters.toSorted());
        }

        expect(
          new Set(decisions.map(([, decision]) => decision.instructions)).size
        ).toBe(length);
      })
  );

  it.effect.prop(
    "reads the chosen characters in position order, as confident as its weakest character",
    {
      alphabet: Alphabet,
      picks: Arbitrary.array(Arbitrary.schema(Pick), {
        maxLength: 10,
        minLength: 1,
      }),
    },
    ({ alphabet, picks }) =>
      Effect.gen(function* readingContract() {
        const letters = lettersOf(alphabet);

        const answers = picks.map(({ basisPoints, index, reported }) => {
          const label = letters[index % letters.length] ?? "";
          const probability = basisPoints / 10_000;

          return reported
            ? answerOf(letters, label, 0.5 + probability / 2, probability)
            : answerOf(letters, label, probability);
        });

        const reading = yield* readWith(
          modelAnswering(() => Effect.succeed(keyed(answers)), []),
          captchaOf([1, 2, 3], "image/png", answers.length, alphabet)
        );

        expect(reading.text).toBe(answers.map(({ label }) => label).join(""));
        expect(reading.solver).toBe("clef");

        expect(reading.confidence).toBeCloseTo(
          Math.min(...picks.map(({ basisPoints }) => basisPoints / 10_000)),
          9
        );
      })
  );

  it.effect.prop(
    "reports refusals and answers outside the question as unreadable under the solver's name",
    { fault: Fault, length: between(1, 6) },
    ({ fault, length }) =>
      Effect.gen(function* faultContract() {
        const letters = lettersOf(null);
        const sound = Array.from({ length }, () => answerOf(letters, "Q", 0.5));

        const reply = Match.valueTags(fault, {
          Overconfident: () =>
            Effect.succeed(
              keyed(sound.with(length - 1, answerOf(letters, "Q", 0.5, 1.5)))
            ),
          Refused: () => Effect.fail(refused),
          Unanswered: () => Effect.succeed(keyed(sound.slice(1))),
          Unlisted: () =>
            Effect.succeed(
              keyed(
                sound.with(length - 1, {
                  ...answerOf(letters, "Q", 0.5),
                  label: "?",
                })
              )
            ),
        });

        const failure = yield* Effect.flip(
          readWith(
            modelAnswering(() => reply, []),
            captchaOf([1, 2, 3], "image/png", length, null)
          )
        );

        expect(failure).toBeInstanceOf(CaptchaUnreadable);
        expect(failure.solver).toBe("clef");
      })
  );

  it.effect.prop(
    "asks nothing without a length, with fewer than two distinct characters, or when preparing the captcha fails",
    { unanswerable: Unanswerable },
    ({ unanswerable }) =>
      Effect.gen(function* unanswerableContract() {
        const asked: DecisionModel.ProviderOptions[] = [];
        const model = modelAnswering(() => Effect.succeed({}), asked);

        const unprepared = new CaptchaUnreadable({
          reason: "JPEG decoding failed",
          solver: "upscale",
        });

        const failure = yield* Effect.flip(
          Match.valueTags(unanswerable, {
            OneLetter: ({ letter }) =>
              readWith(
                model,
                captchaOf([1, 2, 3], "image/png", 4, letter.repeat(3))
              ),
            UnknownLength: () =>
              readWith(model, captchaOf([1, 2, 3], "image/png", null, null)),
            Unprepared: () =>
              readWith(model, captchaOf([1, 2, 3], "image/jpeg", 4, null), () =>
                Effect.fail(unprepared)
              ),
          })
        );

        expect(failure._tag).toBe("CaptchaUnreadable");
        expect(asked).toStrictEqual([]);

        if (Predicate.isTagged(unanswerable, "Unprepared")) {
          expect(failure).toBe(unprepared);
        }
      })
  );
});
