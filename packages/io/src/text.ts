export const textPrefix = (text: string, length: number) =>
  text.slice(0, Math.max(0, length)).replace(/[\uD800-\uDBFF]$/u, "");

// oxlint-disable-next-line no-control-regex
const INLINE_UNSAFE = /[`\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

const BLOCK_UNSAFE =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

const FENCE_RUN = /`{3,}/gu;
const JSON_UNSAFE = /[`\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

const escapeChar = (character: string) =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

export const escapeDisplayText = (text: string, format: "inline" | "block" | "json") => {
  switch (format) {
    case "inline":
      return text.replaceAll(INLINE_UNSAFE, escapeChar);
    case "json":
      return text.replaceAll(JSON_UNSAFE, escapeChar);
    case "block":
      return text
        .replaceAll(BLOCK_UNSAFE, escapeChar)
        .replaceAll(FENCE_RUN, (run) => String.raw`\u0060`.repeat(run.length));
  }
};

/** Replaces every exact occurrence of a secret value with `[REDACTED]`, longest first. */
export const secretRedactor = (secrets: ReadonlyArray<string>) => {
  const selected = [...new Set(secrets)]
    .filter((secret) => secret.length > 0)
    .toSorted((a, b) => b.length - a.length);

  const pattern =
    selected.length === 0
      ? null
      : new RegExp(
          selected
            .map((secret) => secret.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
            .join("|"),
          "gu",
        );

  return (value: string) => (pattern === null ? value : value.replace(pattern, "[REDACTED]"));
};

const processDetailCharacters = 300;

export const quotedProcessDetail = (text: string, secrets: ReadonlyArray<string>) => {
  const line =
    secretRedactor(secrets)(text)
      .split("\n")
      .find((entry) => entry.trim() !== "") ?? "";

  return textPrefix(line.trim(), processDetailCharacters);
};
