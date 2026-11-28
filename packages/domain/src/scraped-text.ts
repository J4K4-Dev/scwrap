import { DateTime, Option } from "effect";

export const cleanText = (value: string | undefined) =>
  (value ?? "").replaceAll(/\s+/gu, " ").trim();

export const clockTime = (value: string) => {
  const found = /\b(?<hour>[01]?\d|2[0-3])[:.h](?<minute>[0-5]\d)\b/u.exec(
    value
  );

  return found ? `${found[1]?.padStart(2, "0")}:${found[2]}` : null;
};

export const numericDate = (value: string) => {
  const found =
    /\b(?<day>\d{1,2})\s*[./-]\s*(?<month>\d{1,2})\s*[./\s-]\s*(?<year>\d{4}|\d{2})\b/u.exec(
      value
    );

  if (!found) {
    return null;
  }

  const year = found[3]?.length === 2 ? `20${found[3]}` : found[3];

  return `${year}-${found[2]?.padStart(2, "0")}-${found[1]?.padStart(2, "0")}`;
};

export const localTimeToUtc = (
  date: string | null,
  time: string | null,
  timeZone: string
) =>
  date === null || time === null
    ? null
    : DateTime.makeZoned(`${date}T${time}:00`, {
        adjustForTimeZone: true,
        timeZone,
      }).pipe(Option.map(DateTime.formatIso), Option.getOrNull);
