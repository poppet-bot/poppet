import { OpenTui } from "@effect/ui-opentui";
import { TextAttributes } from "@opentui/core";
import type { BoxOptions, KeyBinding, TextOptions } from "@opentui/core";

import { mascotWidth, renderMascotRows } from "#src/commands/chat/mascot";
import type { MascotExpression } from "#src/commands/chat/mascot";
import { completionMenu } from "#src/commands/chat/tui/completion";
import { composerRef, observeCursor } from "#src/commands/chat/tui/cursor";
import { ChatAppMessage, estimateDraftRows } from "#src/commands/chat/tui/state";
import type {
  ChatAppModel,
  ChatAppMessageType,
  ChatAppProps,
  ChatMessage,
} from "#src/commands/chat/tui/state";

export const transcriptRef = OpenTui.ref("transcript", "scrollbox");

const footerHint =
  "Enter send/queue · Shift+Enter newline · ↑↓ history · PgUp/PgDn scroll · Ctrl-C exit";

const singleLineText: TextOptions = {
  wrapMode: "none",
  truncate: true,
};

const activityHexPalette = [
  "#5f8787",
  "#5fafaf",
  "#5fd7d7",
  "#87d7d7",
  "#afd7d7",
  "#afffff",
  "#d7ffff",
  "#ffffff",
] as const;

const composerKeyBindings: Array<KeyBinding> = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
  { name: "return", shift: true, action: "newline" },
  { name: "return", meta: true, action: "newline" },
  { name: "kpenter", shift: true, action: "newline" },
  { name: "kpenter", meta: true, action: "newline" },
  { name: "linefeed", action: "newline" },
];

const renderActivityStatus = (
  h: OpenTui.H<ChatAppMessageType>,
  activity: "Thinking" | "Responding",
  frame: number,
  glow: boolean,
  suffix: string,
) => {
  if (!glow) {
    const dots = ".".repeat((Math.floor(frame / 3) % 3) + 1);

    return h.text.style(singleLineText).children(`${activity}${dots}${suffix}`);
  }

  const label = `${activity}...`;
  const center = ((frame / 2) % (label.length + 6)) - 3;

  const spans = Array.from(label, (character, index) => {
    const strength = Math.max(0, 1 - Math.abs(index - center) / 3);
    const paletteIndex = Math.round(strength * (activityHexPalette.length - 1));
    const fg = activityHexPalette[paletteIndex] ?? activityHexPalette[0];

    return h.span.style({ fg }).children(character);
  });

  return h.text
    .style(singleLineText)
    .children(
      ...spans,
      suffix.length > 0 ? h.span.style({ attributes: TextAttributes.DIM }).children(suffix) : null,
    );
};

const renderMascotBlock = (h: OpenTui.H<ChatAppMessageType>, expression: MascotExpression) =>
  h.box
    .style({ flexDirection: "column", flexShrink: 0, width: mascotWidth })
    .children(
      ...renderMascotRows(expression).map((spans, rowIndex) =>
        h.text
          .key(`mascot-${rowIndex}`)
          .children(
            ...spans.map((span, spanIndex) =>
              span.fg !== undefined || span.bg !== undefined
                ? h.span
                    .key(`m-${rowIndex}-${spanIndex}`)
                    .style({ fg: span.fg, bg: span.bg })
                    .children(span.text)
                : span.text,
            ),
          ),
      ),
    );

const renderWelcomeMessage = (
  h: OpenTui.H<ChatAppMessageType>,
  props: ChatAppProps,
  model: ChatAppModel,
  message: ChatMessage,
) => {
  const mutedStyle = props.color ? { attributes: TextAttributes.DIM } : {};
  const paddedWidth = 1 + mascotWidth;

  if (!props.richColor || model.width < paddedWidth) {
    return h.box
      .key(String(message.id))
      .style({ marginBottom: 1 })
      .children(h.text.style(mutedStyle).children(message.text));
  }

  const mascot = renderMascotBlock(h, props.expression);

  if (model.width >= paddedWidth + 3 + 24) {
    return h.box
      .key(String(message.id))
      .style({
        flexDirection: "row",
        gap: 3,
        paddingLeft: 1,
        marginBottom: 1,
        alignItems: "center",
      })
      .children(
        mascot,
        h.box
          .style({ flexGrow: 1, flexShrink: 1 })
          .children(h.text.style(mutedStyle).children(message.text)),
      );
  }

  return h.box
    .key(String(message.id))
    .style({ flexDirection: "column", gap: 1, paddingLeft: 1, marginBottom: 1 })
    .children(mascot, h.text.style(mutedStyle).children(message.text));
};

const renderTranscriptMessage = (
  h: OpenTui.H<ChatAppMessageType>,
  props: ChatAppProps,
  model: ChatAppModel,
  message: ChatMessage,
) => {
  if (message.kind === "Welcome") {
    return renderWelcomeMessage(h, props, model, message);
  }

  const mutedStyle = props.color ? { attributes: TextAttributes.DIM } : {};

  if (message.kind === "Session") {
    return h.box
      .key(String(message.id))
      .style({ marginBottom: 1 })
      .children(h.text.style(mutedStyle).children(message.text));
  }

  let labelStyle: TextOptions = {};

  if (props.color) {
    if (message.kind === "You") {
      labelStyle = { fg: "#e5c07b", attributes: TextAttributes.BOLD };
    } else if (message.kind === "Poppet") {
      labelStyle = { fg: "#56b6c2", attributes: TextAttributes.BOLD };
    } else if (message.kind === "Error") {
      labelStyle = { fg: "#e06c75" };
    } else {
      labelStyle = { fg: "#56b6c2", attributes: TextAttributes.DIM };
    }
  }

  const body =
    message.kind === "Poppet"
      ? h.markdown.style({
          streaming: message.streaming,
          conceal: true,
          content: message.text,
        })
      : h.text
          .style(message.kind === "Info" || message.kind === "Thinking" ? mutedStyle : {})
          .children(message.text);

  return h.box
    .key(String(message.id))
    .style({ flexDirection: "column", marginBottom: 1 })
    .children(h.text.style(labelStyle).children(message.kind), body);
};

const renderQueuePanel = (
  h: OpenTui.H<ChatAppMessageType>,
  props: ChatAppProps,
  model: ChatAppModel,
  maxRows: number,
) => {
  if ((model.queue.length === 0 && !model.paused) || maxRows <= 0) {
    return null;
  }

  const heading = `${model.paused ? "Queue paused" : "Queued"} · ${model.queue.length}`;
  const controls = model.paused ? "/queue retry · /queue resume" : "/queue remove N";
  const slots = Math.max(0, maxRows - 2);
  const shown = model.queue.length > slots ? Math.max(0, slots - 1) : slots;
  const rows: Array<string> = [heading];

  for (const [index, entry] of model.queue.slice(0, shown).entries()) {
    const files = entry.attachments.length > 0 ? ` [${entry.attachments.length} attached]` : "";
    rows.push(`${index + 1}.${files} ${entry.text.replaceAll(/\s+/g, " ")}`);
  }

  if (model.queue.length > shown && slots > 0) {
    rows.push(`+${model.queue.length - shown} more · /queue remove N`);
  }

  if (maxRows > 1) {
    rows.push(controls);
  }

  const style: TextOptions = props.color
    ? { ...singleLineText, fg: "#56b6c2", attributes: TextAttributes.DIM }
    : singleLineText;

  return h.box
    .key("queue-panel")
    .style({ flexDirection: "column", flexShrink: 0 })
    .children(...rows.map((row, index) => h.text.key(`queue-${index}`).style(style).children(row)));
};

const renderApprovalPanel = (
  h: OpenTui.H<ChatAppMessageType>,
  props: ChatAppProps,
  model: ChatAppModel,
) => {
  if (model.phase !== "waiting" || model.approval === null) {
    return null;
  }

  const label = model.approval.kind === "mcp" ? "MCP action" : "Command";

  const rows = [
    `${label} needs approval`,
    model.approval.summary.replaceAll(/\s+/g, " "),
    "/approve · /approve-always · /deny",
  ];

  const style: TextOptions = props.color ? { ...singleLineText, fg: "#e5c07b" } : singleLineText;

  return h.box
    .key("approval-panel")
    .style({ flexDirection: "column", flexShrink: 0 })
    .children(
      ...rows.map((row, index) => h.text.key(`approval-${index}`).style(style).children(row)),
    );
};

export const renderChatView = (
  h: OpenTui.H<ChatAppMessageType>,
  model: ChatAppModel,
  props: ChatAppProps,
) => {
  if (model.width < 12 || model.height < 7) {
    return h.box
      .style({ width: "100%", height: "100%" })
      .children(h.text("Resize terminal to continue"));
  }

  const mutedStyle = props.color ? { attributes: TextAttributes.DIM } : {};
  const draftRows = estimateDraftRows(model.draft, model.width);

  const composerHeight = Math.max(
    1,
    Math.min(draftRows, Math.max(1, Math.floor(model.height / 3)), Math.max(1, model.height - 6)),
  );

  const approvalRows = model.phase === "waiting" && model.approval !== null ? 3 : 0;
  const availableRows = Math.max(0, model.height - composerHeight - 6 - approvalRows);
  const menu = completionMenu(model);
  const menuRows = Math.min(menu?.items.length ?? 0, 5, Math.max(1, availableRows));
  const menuStart = Math.max(0, (menu?.index ?? 0) - menuRows + 1);
  const maxQueueRows = Math.min(Math.floor(model.height / 3), availableRows - menuRows);

  const attachmentSuffix =
    model.attachments.length > 0 ? ` · ${model.attachments.length} attached` : "";

  let statusElement;

  if (model.phase === "thinking") {
    statusElement = renderActivityStatus(
      h,
      "Thinking",
      model.activityFrame,
      props.richColor,
      attachmentSuffix,
    );
  } else if (model.phase === "responding") {
    statusElement = renderActivityStatus(
      h,
      "Responding",
      model.activityFrame,
      props.richColor,
      attachmentSuffix,
    );
  } else {
    let statusLabel = "Ready";

    if (model.phase === "loading") {
      statusLabel = "Loading history…";
    } else if (model.phase === "waiting") {
      statusLabel = "Waiting for approval";
    } else if (model.phase === "failed") {
      statusLabel = model.paused ? "Request failed · Queue paused" : "Request failed";
    }

    const statusStyle: TextOptions = { ...mutedStyle, ...singleLineText };
    statusElement = h.text.style(statusStyle).children(`${statusLabel}${attachmentSuffix}`);
  }

  const composerBoxStyle: BoxOptions = {
    border: true,
    borderStyle: "rounded",
    paddingLeft: 1,
    paddingRight: 1,
    flexShrink: 0,
  };

  if (props.color) {
    composerBoxStyle.borderColor = "#56b6c2";
  }

  return h.box.style({ flexDirection: "column", width: "100%", height: "100%" }).children(
    h.box
      .key("header")
      .style({ flexShrink: 0, marginBottom: 1 })
      .children(h.text(props.color ? h.b("Poppet chat") : "Poppet chat")),
    h.scrollbox
      .key("transcript")
      .ref(transcriptRef)
      .style({
        flexGrow: 1,
        flexShrink: 1,
        scrollY: true,
        stickyScroll: true,
        stickyStart: "bottom",
        viewportCulling: true,
      })
      .children(
        ...model.messages.map((message) => renderTranscriptMessage(h, props, model, message)),
      ),
    h.box.key("status").style({ flexShrink: 0 }).children(statusElement),
    renderApprovalPanel(h, props, model),
    renderQueuePanel(h, props, model, maxQueueRows),
    ...(menu
      ? menu.items.slice(menuStart, menuStart + menuRows).map((item, offset) => {
          const selected = menuStart + offset === menu.index;

          const label =
            (selected ? "› " : "  ") +
            item.name +
            (item.description ? "  " + item.description : "");

          return h.text
            .key("completion-" + item.name)
            .style({ ...singleLineText, flexShrink: 0 })
            .children(selected && props.color ? h.b(label) : label);
        })
      : []),
    h.box
      .key("composer-box")
      .style(composerBoxStyle)
      .children(
        h.textarea
          .key("composer")
          .ref(composerRef)
          .onMount(observeCursor({}))
          .focused(true)
          .value(model.draft)
          .style({
            height: composerHeight,
            keyBindings: composerKeyBindings,
          })
          .on("input", ({ value }) => ChatAppMessage.UpdatedDraft({ value }))
          .on("submit", ({ value }) => ChatAppMessage.SubmittedDraft({ value })),
      ),
    h.box
      .key("footer")
      .style({ flexShrink: 0 })
      .children(
        h.text
          .style({ ...mutedStyle, ...singleLineText })
          .children(menu ? "↑↓ select · Tab complete · Esc dismiss" : footerHint),
      ),
  );
};
