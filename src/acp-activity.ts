import type { ToolCall, TextContent } from "@agentclientprotocol/sdk";
import type { AcpToolCallUpdate, AcpToolContent } from "./acp-activity-update.js";
import { isRecord, stringProperty } from "./object-validation.js";
import { takeBytes } from "./bounded-text.js";

export const ACTIVITY_RESULT_DETAIL_BYTES = 8192;

export const ACTIVITY_TITLE_DETAIL_BYTES = 2048;

const pathDetailBytes = 1024;

export interface BoundedText {
  readonly text: string;
  readonly cut: boolean;
}

export interface AcpThoughtActivity {
  readonly type: "thought";
  text: string;
  cut: boolean;
}

type DisplayContent =
  { type: "content"; content: TextContent & { type: "text" } } | Extract<AcpToolContent, { type: "diff" }>;

/** Keep unknown kinds, statuses and incomplete diffs readable in unstructured fallbacks. */
export interface DisplayToolCall extends Pick<ToolCall, "toolCallId" | "title" | "locations"> {
  sessionUpdate: "tool_call";
  kind: string;
  status: string;
  content?: DisplayContent[];
  _meta?: { "me.voegele.acp": { truncated: true } };
}

export interface AcpToolActivity {
  readonly type: "tool";
  call: DisplayToolCall;
  path?: string;
  isWrite?: boolean;
  mcpOperation?: string;
  script?: BoundedText;
  rawFallback?: BoundedText;
  hasTerminal?: boolean;
}

export type AcpActivity = AcpThoughtActivity | AcpToolActivity;

/** Removes terminal escape sequences and non-display control characters. */
export function cleanActivityText(value: string): string {
  const ansiSequence =
    // eslint-disable-next-line no-control-regex
    /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g;
  // eslint-disable-next-line no-control-regex
  const controlCharacter = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
  return value.replaceAll(ansiSequence, "").replaceAll(controlCharacter, "");
}

function mcpOperation(value: AcpToolCallUpdate["rawInput"]): string | undefined {
  if (!isRecord(value)) return undefined;
  const nested = value.call;
  const candidate =
    typeof nested === "string"
      ? nested
      : (stringProperty(nested, "tool", "toolName", "name") ??
        stringProperty(value, "tool", "toolName", "name", "describe"));
  if (candidate !== undefined && /^[\w.\-/:]{1,128}$/u.test(candidate)) return candidate;
  return typeof value.search === "string" ? "search" : undefined;
}

function inputPath(value: AcpToolCallUpdate["rawInput"]): string | undefined {
  if (value && typeof value === "object" && !Array.isArray(value) && "path" in value && typeof value.path === "string")
    return value.path;
  return undefined;
}

function createTextBlock(text: string): DisplayContent {
  return { type: "content", content: { type: "text", text } };
}

export function boundContent(content: readonly DisplayContent[], limit = ACTIVITY_RESULT_DETAIL_BYTES) {
  const result: DisplayContent[] = [];
  let left = limit;
  let cut = false;
  for (const item of content) {
    if (item.type === "content") {
      const bounded = takeBytes(cleanActivityText(item.content.text), left);
      result.push(createTextBlock(bounded.text));
      left -= Buffer.byteLength(bounded.text, "utf8");
      cut ||= bounded.cut;
    } else {
      const old = typeof item.oldText === "string" ? takeBytes(cleanActivityText(item.oldText), left) : undefined;
      if (old) left -= Buffer.byteLength(old.text, "utf8");
      const next = typeof item.newText === "string" ? takeBytes(cleanActivityText(item.newText), left) : undefined;
      if (next) left -= Buffer.byteLength(next.text, "utf8");
      const oldField = item.oldText === null ? { oldText: null } : {};
      const path = takeBytes(cleanActivityText(item.path), Math.min(pathDetailBytes, limit));
      cut ||= path.cut;
      result.push({
        type: "diff",
        path: path.text,
        ...oldField,
        ...(old ? { oldText: old.text } : {}),
        ...(next ? { newText: next.text } : {}),
      });
      cut ||= Boolean(old?.cut || next?.cut);
    }
    if (left === 0) cut ||= content.length > result.length;
    if (left === 0) break;
  }
  return { content: result, cut };
}

function rawFallback(value: AcpToolCallUpdate["rawOutput"]): BoundedText | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("content" in value) ||
    !Array.isArray(value.content)
  )
    return undefined;
  let text = "";
  let cut = false;
  let found = false;
  for (const item of value.content as readonly unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item) || !("text" in item) || typeof item.text !== "string")
      continue;
    const separator = found ? "\n\n" : "";
    const bounded = takeBytes(
      `${separator}${cleanActivityText(item.text)}`,
      ACTIVITY_RESULT_DETAIL_BYTES - Buffer.byteLength(text, "utf8"),
    );
    text += bounded.text;
    found = true;
    cut ||= bounded.cut;
  }
  return found ? { text, cut } : undefined;
}

interface ToolState {
  readonly event: AcpToolActivity;
  titleCut?: boolean;
  locationsCut?: boolean;
  contentCut?: boolean;
  terminalReference?: boolean;
  content?: DisplayContent[];
  terminal: string;
  terminalCut: boolean;
}

export function boundTerminal(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const tail = Math.floor(limit / 4);
  const separator = "\n\n";
  return takeBytes(text, limit - tail - separator.length).text + separator + takeBytes(text, tail, true).text;
}

function applyToolDetails(state: ToolState, call: DisplayToolCall, update: AcpToolCallUpdate): void {
  if (update.title !== undefined) {
    const title = takeBytes(cleanActivityText(update.title), ACTIVITY_TITLE_DETAIL_BYTES);
    call.title = title.text;
    state.titleCut = title.cut;
  }
  if (update.toolKind !== undefined) call.kind = update.toolKind;
  if (update.status !== undefined) call.status = update.status;
  if (!update.locations) return;
  state.locationsCut = update.locationsCut === true;
  call.locations = update.locations.map(({ path, line }) => {
    const bounded = takeBytes(cleanActivityText(path), pathDetailBytes);
    state.locationsCut ||= bounded.cut;
    return { path: bounded.text, ...(line === undefined ? {} : { line }) };
  });
}

function applyToolOutput(state: ToolState, call: DisplayToolCall, update: AcpToolCallUpdate): void {
  if (update.content) {
    state.terminalReference = update.content.some((item) => item.type === "terminal");
    const blocks = update.content
      .filter((item) => item.type !== "terminal")
      .map((item) => (item.type === "content" ? createTextBlock(item.text) : item));
    const bounded = boundContent(blocks);
    state.content = bounded.content;
    state.contentCut = bounded.cut || update.contentCut === true;
  }
  if (update.terminalOutput) {
    const text = state.terminal + cleanActivityText(update.terminalOutput.data);
    state.terminal = boundTerminal(text, ACTIVITY_RESULT_DETAIL_BYTES);
    state.terminalCut ||= state.terminal !== text || update.terminalOutput.originalBytes !== undefined;
  }
  if (state.terminal) {
    state.event.hasTerminal = true;
    call.content = [...(state.content ?? []), createTextBlock(state.terminal)];
  } else if (state.content) call.content = state.content;
}

/** Applies bounded field-specific tool patches, independently of scheduling and cards. */
export class AcpToolModel {
  readonly events: AcpToolActivity[] = [];

  readonly #tools = new Map<string, ToolState>();

  #closed = false;

  close(): void {
    this.#closed = true;
    this.events.length = 0;
    this.#tools.clear();
  }

  release(events: readonly AcpToolActivity[]): void {
    for (const event of events) {
      const index = this.events.indexOf(event);
      if (index !== -1) this.events.splice(index, 1);
      this.#tools.delete(event.call.toolCallId);
    }
  }

  accept(update: AcpToolCallUpdate): AcpToolActivity | undefined {
    if (this.#closed) return undefined;
    let state = update.toolCallId ? this.#tools.get(update.toolCallId) : undefined;
    if (!state) {
      if (update.kind !== "tool_call") return undefined;
      const toolCallId = update.toolCallId?.trim() ? update.toolCallId : crypto.randomUUID();
      const event: AcpToolActivity = {
        type: "tool",
        call: { sessionUpdate: "tool_call", toolCallId, title: "Tool", kind: "other", status: "pending" },
      };
      state = { event, terminal: "", terminalCut: false };
      this.events.push(event);
      this.#tools.set(toolCallId, state);
    }
    const { event } = state;
    const call = { ...event.call };
    applyToolDetails(state, call, update);
    applyToolOutput(state, call, update);
    if (
      state.titleCut ||
      state.locationsCut ||
      state.contentCut ||
      state.terminalCut ||
      (state.terminalReference && !state.terminal)
    )
      call._meta = { "me.voegele.acp": { truncated: true } };
    else delete call._meta;
    event.call = call;
    this.#applyRoomDetails(event, update);
    return event;
  }

  #applyRoomDetails(event: AcpToolActivity, update: AcpToolCallUpdate): void {
    if (update.rawInput !== undefined) {
      const path = inputPath(update.rawInput);
      if (path !== undefined) event.path = takeBytes(cleanActivityText(path), pathDetailBytes).text;
      if (
        update.rawInput &&
        typeof update.rawInput === "object" &&
        !Array.isArray(update.rawInput) &&
        "content" in update.rawInput &&
        typeof update.rawInput.content === "string"
      )
        event.isWrite = true;
      const operation = mcpOperation(update.rawInput);
      if (operation !== undefined) event.mcpOperation = operation;
      if (event.call.title === "mcpScript" || event.call.title === "codemode") {
        const script = stringProperty(update.rawInput, "code");
        if (script !== undefined) event.script = takeBytes(cleanActivityText(script), ACTIVITY_RESULT_DETAIL_BYTES);
      }
    }
    if (update.rawOutput !== undefined) {
      const fallback = rawFallback(update.rawOutput);
      if (fallback) event.rawFallback = update.activityCut ? { ...fallback, cut: true } : fallback;
      else delete event.rawFallback;
    }
    if (event.script && update.activityCut) event.script = { ...event.script, cut: true };
  }
}
