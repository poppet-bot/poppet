import type { Message } from "@poppet/provider";
import type { SkillSnapshot } from "@poppet/store";
import { Effect } from "effect";

import { AgentError } from "#src/errors";
import { skillAuthorityRule } from "#src/skills/skills";
import type { Skills } from "#src/skills/skills";

const code = /```[\s\S]*?(?:```|$)|`[^`\n]*`/gu;

const mention = /(?<=^|[\s("'[])\$([A-Za-z0-9_-]{0,128})(?=[.,;:!?)"'\]]*(?:\s|$))/gu;

export const skillMentionAt = (text: string, cursor: number) => {
  // Keep UTF-16 offsets for replacement. A still-open inline span also hides suggestions while typing.
  const masked = text.replaceAll(code, (span) => " ".repeat(span.length));
  const lineStart = text.lastIndexOf("\n", cursor - 1) + 1;

  if (masked.slice(lineStart, cursor).includes("`")) {
    return undefined;
  }

  for (const match of masked.matchAll(mention)) {
    const start = match.index;
    const end = start + match[0].length;

    if (start < cursor && cursor <= end) {
      return { start, end, query: text.slice(start + 1, cursor) };
    }
  }

  return undefined;
};

export const mentionedSkills = (text: string) => [
  ...new Set(
    Array.from(text.replaceAll(code, " ").matchAll(mention), (match) => match[1] ?? "").filter(
      Boolean,
    ),
  ),
];

export const loadMentionedSkills = (
  skills: Skills["Service"],
  text: string,
  selected: string | null,
  maxMentions: number,
): Effect.Effect<ReadonlyArray<SkillSnapshot>, AgentError> =>
  Effect.gen(function* () {
    const candidates = mentionedSkills(text);

    if (candidates.length === 0) {
      return [];
    }

    const listed = new Set(yield* skills.list);
    const names = candidates.filter((name) => listed.has(name) && name !== selected);

    if (names.length > maxMentions) {
      return yield* Effect.fail(
        new AgentError({
          reason: "invalid-request",
          message: `Name at most ${maxMentions} skills in one message.`,
        }),
      );
    }

    return yield* Effect.forEach(names, (name) =>
      skills.load(name).pipe(
        Effect.mapError(
          () =>
            new AgentError({
              reason: "invalid-request",
              message: `The skill ${JSON.stringify(name)} named in this message is invalid. Check it with skills show, or write the name without $.`,
            }),
        ),
      ),
    );
  });

const guidance = [
  "The owner named these skills in this message; they follow as JSON.",
  "Apply them to this request.",
  skillAuthorityRule,
].join(" ");

export const withMentionedSkills = (message: Message): Message => {
  if (message.role !== "user" || message.skills === undefined) {
    return message;
  }

  const { skills, ...rest } = message;

  return { ...rest, text: `${message.text}\n\n${guidance}\n${JSON.stringify(skills)}` };
};
