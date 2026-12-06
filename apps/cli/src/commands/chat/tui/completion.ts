import { skillMentionAt } from "@poppet/agent";

import type { ChatAppModel } from "#src/commands/chat/tui/state";

interface Candidate {
  readonly name: string;
  readonly description?: string;
  readonly argument?: "required" | "optional";
  readonly continue?: boolean;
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

export const attachPathTarget = (draft: string, cursor: number) => {
  const span = /^\s*\/attach[ \t]+([^\n]*)$/du.exec(draft)?.indices?.[1];

  if (!span) {
    return undefined;
  }

  const [pathStart, end] = span;

  if (cursor < pathStart || cursor > end) {
    return undefined;
  }

  const beforeCursor = draft.slice(pathStart, cursor);
  const slash = beforeCursor.lastIndexOf("/");
  const directory = slash >= 0 ? beforeCursor.slice(0, slash + 1) : "";
  const query = slash >= 0 ? beforeCursor.slice(slash + 1) : beforeCursor;

  return {
    start: pathStart + directory.length,
    end,
    directory,
    query,
  };
};

const completionTarget = (model: ChatAppModel) => {
  const { draft, cursor } = model;
  const command = commandTarget(/^\s*(\/[a-z]*)(?=\s|$)/du, draft, cursor);

  if (command && command.query !== "") {
    return {
      ...command,
      caseInsensitive: false,
      candidates:
        model.phase === "waiting" && model.approval !== null
          ? [...approvalCommands, ...commands]
          : commands,
    };
  }

  if (/^\s*\/queue(?:\s|$)/u.test(draft)) {
    const action = commandTarget(/^\s*\/queue ([a-z]*)(?=\s|$)/du, draft, cursor);

    return action && { ...action, caseInsensitive: false, candidates: queueActions(model) };
  }

  const attachPath = attachPathTarget(draft, cursor);

  if (attachPath) {
    const entries =
      model.pathCompletion?.directory === attachPath.directory ? model.pathCompletion.entries : [];

    const showHidden = attachPath.query.startsWith(".");

    const candidates: Array<Candidate> = [
      ...(attachPath.directory === "" && attachPath.query === "~"
        ? [{ name: "~/", continue: true }]
        : []),
      ...entries
        .filter((entry) => showHidden || !entry.name.startsWith("."))
        .map((entry): Candidate =>
          entry.kind === "directory"
            ? { name: entry.name + "/", continue: true }
            : { name: entry.name },
        ),
    ];

    return {
      start: attachPath.start,
      end: attachPath.end,
      query: attachPath.query,
      caseInsensitive: true,
      candidates,
    };
  }

  if (!draft.includes("$") || /^\s*\/attach(?:\s|$)/u.test(draft)) {
    return undefined;
  }

  const mention = skillMentionAt(draft, cursor);

  return (
    mention && {
      ...mention,
      query: "$" + mention.query,
      caseInsensitive: false,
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
  const query = target.caseInsensitive ? target.query.toLowerCase() : target.query;

  for (const item of target.candidates) {
    const name = target.caseInsensitive ? item.name.toLowerCase() : item.name;

    if (name.startsWith(query)) {
      prefixes.push(item);
    } else if (matchesSubsequence(name, query)) {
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
