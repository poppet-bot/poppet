import { skillMentionAt } from "@poppet/agent";

import type { ChatAppModel } from "#src/commands/chat/tui/state";

interface Candidate {
  readonly name: string;
  readonly description?: string;
  readonly argument?: "required" | "optional";
}

const commands: ReadonlyArray<Candidate> = [
  { name: "/attach", description: "Attach a file to the next message", argument: "required" },
  { name: "/exit", description: "Leave chat" },
  { name: "/queue", description: "Manage queued messages", argument: "optional" },
];

const approvalCommands: ReadonlyArray<Candidate> = [
  { name: "/approve", description: "Run the waiting action once" },
  { name: "/approve-always", description: "Run it and save a rule for similar actions" },
  { name: "/deny", description: "Refuse the waiting action" },
];

const queueActions = (model: ChatAppModel): Array<Candidate> => [
  ...(model.queue.length > 0
    ? [
        {
          name: "remove",
          description: "Remove a queued message by number",
          argument: "required" as const,
        },
      ]
    : []),
  ...(model.paused
    ? [
        { name: "resume", description: "Continue with the next queued message" },
        { name: "retry", description: "Retry the failed message" },
      ]
    : []),
];

const matchesSubsequence = (name: string, query: string) => {
  let index = 0;

  for (const char of name) {
    if (char === query[index]) {
      index++;
    }
  }

  return index === query.length;
};

const commandTarget = (pattern: RegExp, draft: string, cursor: number) => {
  const span = pattern.exec(draft)?.indices?.[1];

  if (!span) {
    return undefined;
  }

  const [start, end] = span;

  if (cursor < start || cursor > end) {
    return undefined;
  }

  return { start, end, query: draft.slice(start, cursor) };
};

const completionTarget = (model: ChatAppModel) => {
  const { draft, cursor } = model;
  const command = commandTarget(/^\s*(\/[a-z]*)(?=\s|$)/du, draft, cursor);

  if (command && command.query !== "") {
    return {
      ...command,
      candidates:
        model.phase === "waiting" && model.approval !== null
          ? [...approvalCommands, ...commands]
          : commands,
    };
  }

  if (/^\s*\/queue(?:\s|$)/u.test(draft)) {
    const action = commandTarget(/^\s*\/queue ([a-z]*)(?=\s|$)/du, draft, cursor);

    return action && { ...action, candidates: queueActions(model) };
  }

  if (!draft.includes("$") || /^\s*\/attach(?:\s|$)/u.test(draft)) {
    return undefined;
  }

  const mention = skillMentionAt(draft, cursor);

  return (
    mention && {
      ...mention,
      query: "$" + mention.query,
      candidates: (model.skillNames ?? []).map((name): Candidate => ({ name: "$" + name })),
    }
  );
};

export const completionMenu = (model: ChatAppModel) => {
  if (model.dismissedCursor === model.cursor || model.height < 8 || model.width < 12) {
    return undefined;
  }

  const target = completionTarget(model);

  if (!target) {
    return undefined;
  }

  const prefixes: Array<Candidate> = [];
  const fuzzy: Array<Candidate> = [];

  for (const item of target.candidates) {
    if (item.name.startsWith(target.query)) {
      prefixes.push(item);
    } else if (matchesSubsequence(item.name, target.query)) {
      fuzzy.push(item);
    }
  }

  const items = [...prefixes, ...fuzzy];
  const index = Math.min(model.completionIndex, items.length - 1);
  const selected = items[index];

  return (
    selected && {
      start: target.start,
      end: target.end,
      query: target.query,
      items,
      index,
      selected,
    }
  );
};
