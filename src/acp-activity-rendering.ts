import type { AcpActivity, AcpToolActivity, DisplayToolCall } from "./acp-activity.js";
import {
  ACTIVITY_RESULT_DETAIL_BYTES,
  ACTIVITY_TITLE_DETAIL_BYTES,
  boundTerminal,
  cleanActivityText,
} from "./acp-activity.js";
import { OUTPUT_TRUNCATION_MARKER } from "./response-rendering.js";
import { takeBytes } from "./bounded-text.js";
import { createActivitySnapshot, type ActivitySnapshot } from "./activity-snapshot.js";
import type { ActivityCard } from "./activity-card-collector.js";
import { renderMatrixText } from "./matrix-text-rendering.js";
import { escapeHtml } from "./html.js";

export const ACTIVITY_RESULT_PREVIEW_BYTES = 256;

export const ACTIVITY_TITLE_PREVIEW_BYTES = 160;

export interface RenderedAcpActivity {
  readonly activity?: ActivitySnapshot;
  readonly body: string;
  readonly formattedBody: string;
}

type Color = "#000000" | "#008000" | "#C00000";
interface Segment {
  readonly text: string;
  readonly color?: Color;
}
interface Output {
  readonly segments: readonly Segment[];
  readonly plain: string;
  readonly cut: boolean;
  readonly terminal: boolean;
}

function html(value: string): string {
  return escapeHtml(value).replaceAll("\n", "&#10;");
}

function span(value: string, color: Color): string {
  return `<span data-mx-color="${color}">${html(value)}</span>`;
}

function code(segments: readonly Segment[]): string {
  return `<pre><code>${segments.map((part) => (part.color ? span(part.text, part.color) : html(part.text))).join("")}</code></pre>`;
}

function clipSegments(
  segments: readonly Segment[],
  limit: number,
  fromEnd = false,
): { segments: Segment[]; cut: boolean } {
  const ordered = fromEnd ? [...segments].reverse() : segments;
  const result: Segment[] = [];
  let left = limit;
  let cut = false;
  for (const segment of ordered) {
    const part = takeBytes(segment.text, left, fromEnd);
    if (part.text)
      result.push({
        text: part.text,
        ...(segment.color ? { color: segment.color } : {}),
      });
    left -= Buffer.byteLength(part.text, "utf8");
    if (part.cut) {
      cut = true;
      break;
    }
  }
  if (result.length < segments.length) cut = true;
  if (fromEnd) result.reverse();
  return { segments: result, cut };
}

function plain(segments: readonly Segment[]): string {
  return segments.map((part) => part.text).join("");
}

function thoughtParagraphs(value: string): string[] {
  return value
    .trim()
    .split(/\n\s*\n/u)
    .map((paragraph) => {
      const trimmed = paragraph.trim();
      const heading = /^(\*\*|__)([\s\S]+)\1$/u.exec(trimmed);
      return heading ? heading[2]!.trim() : trimmed;
    })
    .filter(Boolean);
}

function getToolName(tool: DisplayToolCall, room?: AcpToolActivity): string {
  if (tool.title.toLowerCase() === "mcp" || /^mcp__[\w-]+$/iu.test(tool.title)) return "MCP";
  if (tool.kind === "execute") return "Execute";
  if (tool.kind === "read") return "Read";
  if (tool.kind === "edit") {
    if (tool.title.toLowerCase() === "write" || room?.isWrite) return "Write";
    return "Edit";
  }
  return "Tool";
}

function formatToolTitle(tool: DisplayToolCall, name: string, room?: AcpToolActivity): string {
  const path = tool.locations?.[0]?.path ?? room?.path ?? tool.content?.find((item) => item.type === "diff")?.path;
  if (name === "MCP") {
    const server = /^mcp__([\w-]+)$/iu.exec(tool.title)?.[1];
    if (server && room?.mcpOperation) return `MCP(${server}/${room.mcpOperation})`;
    if (room?.mcpOperation) return `MCP(${room.mcpOperation})`;
    return server ? `MCP(${server})` : "MCP";
  }
  const argument = name === "Execute" || name === "Tool" ? tool.title : path;
  return `${name}(${cleanActivityText(argument ?? "")})`;
}

function statusPalette(status: string): {
  rail: Color | "#808080";
  background: string;
  label: string;
} {
  switch (status) {
    case "completed": {
      return { rail: "#008000", background: "#E6F4EA", label: "completed" };
    }
    case "failed": {
      return { rail: "#C00000", background: "#FCE8E6", label: "failed" };
    }
    case "in_progress": {
      return { rail: "#000000", background: "#F2F2F2", label: "running" };
    }
    default: {
      return { rail: "#808080", background: "#EAEAEA", label: "pending" };
    }
  }
}

function titleMarkup(title: string, status: string): string {
  const colors = statusPalette(status);
  return `<span data-mx-bg-color="${colors.background}"><span data-mx-color="${colors.rail}">┃</span> ${span(`🔧 ${title}`, "#000000")}</span>`;
}

function compactTool(title: string, label: string, maxHtmlBytes: number): RenderedAcpActivity {
  let budget = Math.min(Buffer.byteLength(title, "utf8"), maxHtmlBytes);
  for (;;) {
    const bounded = takeBytes(title, budget);
    const body = `[${label}] 🔧 ${bounded.text} (truncated)`;
    const formattedBody = `<p>🔧 ${html(bounded.text)} (truncated)</p>`;
    if (Buffer.byteLength(formattedBody, "utf8") <= maxHtmlBytes || budget <= 0) return { body, formattedBody };
    budget = Math.max(0, Math.floor(budget / 2));
  }
}

function lineSegments(text: string, sign: "-" | "+", color: Color): { segments: Segment[]; cut: boolean } {
  const bounded = takeBytes(text, ACTIVITY_RESULT_DETAIL_BYTES);
  const lines = bounded.text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const segments: Segment[] = [];
  for (const [index, line] of lines.entries()) {
    segments.push({ text: sign, color }, { text: `${index + 1} `, color: "#000000" }, { text: line, color });
    if (index < lines.length - 1 || bounded.text.endsWith("\n")) segments.push({ text: "\n" });
  }
  return { segments, cut: bounded.cut };
}

function renderToolResult(tool: DisplayToolCall, room?: AcpToolActivity): Output | undefined {
  const blocks = tool.content ?? [];
  const display = room?.hasTerminal && blocks.length > 1 ? blocks.slice(0, -1) : blocks;
  if (display.length > 0) {
    const segments: Segment[] = [];
    let sourceCut = false;
    for (const item of display) {
      if (segments.length > 0) segments.push({ text: "\n\n" });
      if (item.type === "content") {
        segments.push({ text: item.content.text });
      }
      if (item.type === "diff") {
        if (typeof item.oldText === "string") {
          const old = lineSegments(cleanActivityText(item.oldText), "-", "#C00000");
          segments.push(...old.segments, { text: "\n" });
          sourceCut ||= old.cut;
        }
        if (typeof item.newText === "string") {
          const next = lineSegments(cleanActivityText(item.newText), "+", "#008000");
          segments.push(...next.segments);
          sourceCut ||= next.cut;
        }
      }
    }
    const clipped = clipSegments(segments, ACTIVITY_RESULT_DETAIL_BYTES);
    return {
      segments: clipped.segments,
      plain: plain(clipped.segments),
      cut: clipped.cut || sourceCut || !!tool._meta,
      terminal: blocks.length === 1 && (room ? !!room.hasTerminal : tool.kind === "execute"),
    };
  }
  if (room?.rawFallback) {
    return {
      segments: [{ text: room.rawFallback.text }],
      plain: room.rawFallback.text,
      cut: room.rawFallback.cut || !!tool._meta,
      terminal: false,
    };
  }
  return undefined;
}

/** Presents retained activity as Matrix plain text and HTML within the message budget. */
export function renderAcpActivity(event: AcpActivity, maxHtmlBytes = 32_768): RenderedAcpActivity {
  if (event.type === "thought") {
    const source = cleanActivityText(
      event.cut && event.text.endsWith(OUTPUT_TRUNCATION_MARKER)
        ? event.text.slice(0, -OUTPUT_TRUNCATION_MARKER.length)
        : event.text,
    );
    let budget = Math.min(ACTIVITY_RESULT_DETAIL_BYTES, maxHtmlBytes);
    for (;;) {
      const bounded = takeBytes(source, budget);
      const paragraphs = thoughtParagraphs(bounded.text);
      const suffix = bounded.cut || event.cut ? " (truncated)" : "";
      const body =
        paragraphs.length > 0
          ? `${paragraphs.map((paragraph) => `💭 ${paragraph}`).join("\n\n")}${suffix}`
          : `💭${suffix}`;
      const formattedBody =
        paragraphs.length > 0
          ? paragraphs
              .map((paragraph, index) =>
                renderThoughtParagraph(paragraph + (index === paragraphs.length - 1 ? suffix : "")),
              )
              .join("\n")
          : `<p>💭${suffix}</p>`;
      const result = { body, formattedBody };
      if (Buffer.byteLength(result.formattedBody, "utf8") <= maxHtmlBytes || budget <= 0) return result;
      budget = Math.max(0, Math.floor(budget / 2));
    }
  }
  return renderTool(event.call, maxHtmlBytes, event);
}

function renderTool(event: DisplayToolCall, maxHtmlBytes: number, room?: AcpToolActivity): RenderedAcpActivity {
  const name = getToolName(event, room);
  const script = event.title === "mcpScript" || event.title === "codemode" ? room?.script : undefined;
  const isScript = script !== undefined;
  const command = script?.text ?? (name === "Execute" ? event.title : formatToolTitle(event, name, room));
  const previewSource = isScript ? command.replaceAll(/\s+/gu, " ").trim() : command;
  const boundedPreview = takeBytes(previewSource, ACTIVITY_TITLE_PREVIEW_BYTES);
  const previewCommand = boundedPreview.cut
    ? `${takeBytes(previewSource, ACTIVITY_TITLE_PREVIEW_BYTES - Buffer.byteLength("…", "utf8")).text}…`
    : boundedPreview.text;
  const title = isScript
    ? `${event.title === "codemode" ? "Codemode" : "MCP Script"}(${previewCommand})`
    : name === "Execute"
      ? `Execute(${previewCommand})`
      : previewCommand;
  const titleDetail = takeBytes(
    command,
    Math.min(ACTIVITY_TITLE_DETAIL_BYTES, Math.max(128, Math.floor(maxHtmlBytes / 3))),
  );
  const output = renderToolResult(event, room);
  const titleCut = titleDetail.cut || script?.cut || (event._meta && !output?.plain);
  const palette = statusPalette(event.status);
  const titleSummary = `${title}${titleCut ? " (truncated)" : ""}`;
  const titleHtml =
    isScript || previewCommand !== command
      ? `<details><summary>${titleMarkup(titleSummary, event.status)}</summary>${code([{ text: titleDetail.text }])}</details>`
      : `<p>${titleMarkup(titleSummary, event.status)}</p>`;
  const scriptBody = isScript ? `\nScript:\n${titleDetail.text}${titleCut ? " (truncated)" : ""}` : "";
  if (!output || output.plain.length === 0) {
    if (Buffer.byteLength(titleHtml, "utf8") <= maxHtmlBytes)
      return {
        body: `[${palette.label}] 🔧 ${titleSummary}${scriptBody}`,
        formattedBody: titleHtml,
      };
    return compactTool(titleSummary, palette.label, maxHtmlBytes);
  }
  let detailBytes = ACTIVITY_RESULT_DETAIL_BYTES;
  let previewBytes = ACTIVITY_RESULT_PREVIEW_BYTES;
  for (;;) {
    let detail = clipSegments(output.segments, detailBytes);
    if (output.terminal && detail.cut) {
      detail = {
        segments: [{ text: boundTerminal(output.plain, detailBytes) }],
        cut: true,
      };
    }
    const preview = clipSegments(output.segments, previewBytes, output.terminal);
    const truncated = output.cut || detail.cut;
    const detailDiffers = preview.cut || truncated;
    const body = `[${palette.label}] 🔧 ${titleSummary}${scriptBody}\n${plain(preview.segments)}${truncated ? " (truncated)" : ""}`;
    const resultHtml = detailDiffers
      ? `<details><summary><code>${preview.segments.map((part) => (part.color ? span(part.text, part.color) : html(part.text))).join("")}</code>${truncated ? " (truncated)" : ""}</summary>${code(detail.segments)}</details>`
      : code(detail.segments);
    const formattedBody = `${titleHtml}\n<blockquote>${resultHtml}</blockquote>`;
    if (Buffer.byteLength(formattedBody, "utf8") <= maxHtmlBytes) return { body, formattedBody };
    if (detailBytes > previewBytes) detailBytes = Math.max(previewBytes, Math.floor(detailBytes / 2));
    else if (previewBytes > 16) previewBytes = Math.floor(previewBytes / 2);
    else if (detailBytes > 16) detailBytes = Math.floor(detailBytes / 2);
    else return compactTool(titleSummary, palette.label, maxHtmlBytes);
  }
}

function renderThoughtParagraph(paragraph: string): string {
  const safe = renderMatrixText(paragraph).formattedBody;
  return safe.startsWith("<p>") ? safe.replace(/^<p>/u, "<p>💭 ") : `<p>💭</p>\n${safe}`;
}

function foldCard(html: string, count: number): string {
  return `<details><summary>Past agent events (${count})</summary>${html}</details>`;
}

function joinEntries(entries: readonly RenderedAcpActivity[], collapsed: boolean): RenderedAcpActivity {
  const body = entries.map((entry) => entry.body).join("\n");
  const html = entries.map((entry) => entry.formattedBody).join("\n");
  return { body, formattedBody: collapsed ? foldCard(html, entries.length) : html };
}

export function renderActivitySnapshot(activity: ActivitySnapshot, collapsed: boolean): RenderedAcpActivity {
  const entries = activity.updates.map((call) => renderTool(call, Number.MAX_SAFE_INTEGER));
  return { ...joinEntries(entries, collapsed), activity };
}

/** Measure the complete card, including trusted wrappers and the caller's edit envelope. */
export function renderActivityCard(
  card: ActivityCard,
  maxMessageBytes: number,
  measure: (rendered: RenderedAcpActivity) => number,
  threaded = true,
): RenderedAcpActivity {
  const minDetailBytes = 16;
  const initialBudget = Math.max(64, Math.floor(maxMessageBytes / card.events.length));
  const reduceBudget = (bytes: number) => Math.max(minDetailBytes, Math.floor(bytes * 0.7));
  let budget = initialBudget;
  let activity = threaded ? createActivitySnapshot(card.events) : undefined;
  while (activity) {
    const rendered = renderActivitySnapshot(activity, false);
    const folded = { ...rendered, formattedBody: foldCard(rendered.formattedBody, card.events.length) };
    if (measure(folded) <= maxMessageBytes) return card.collapsed ? folded : rendered;
    if (budget <= minDetailBytes) break;
    budget = reduceBudget(budget);
    activity = createActivitySnapshot(card.events, budget);
  }
  budget = initialBudget;
  for (;;) {
    const entries = card.events.map((event) =>
      threaded && event.type === "tool" ? renderTool(event.call, budget) : renderAcpActivity(event, budget),
    );
    const rendered = joinEntries(entries, card.collapsed);
    if (measure(rendered) <= maxMessageBytes) return rendered;
    if (budget === initialBudget) {
      const { body } = rendered;
      // Keep short results readable even when the styled status rails alone exceed the edit budget.
      const plainHtml = `<pre>${escapeHtml(body)}</pre>`;
      const compact = { body, formattedBody: card.collapsed ? foldCard(plainHtml, entries.length) : plainHtml };
      if (measure(compact) <= maxMessageBytes) return compact;
    }
    if (budget <= minDetailBytes) throw new RangeError("activity card exceeds Matrix event size");
    budget = reduceBudget(budget);
  }
}
