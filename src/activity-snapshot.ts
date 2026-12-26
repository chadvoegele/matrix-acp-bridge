import type { ToolKind, ToolCallStatus, ToolCallContent } from "@agentclientprotocol/sdk";
import {
  ACTIVITY_RESULT_DETAIL_BYTES,
  boundedContent,
  type AcpActivity,
  type AcpToolActivity,
} from "./acp-activity.js";
import { takeBytes } from "./bounded-text.js";

const kinds: readonly ToolKind[] = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
];
const statuses: readonly ToolCallStatus[] = ["pending", "in_progress", "completed", "failed"];

export interface ActivitySnapshot {
  readonly protocolVersion: 1;
  readonly updates: readonly NonNullable<ReturnType<typeof serializeTool>>[];
}

/** Reduce both representations together when an already published entry grows. */
export function limitToolDetail(tool: AcpToolActivity, limit: number): AcpToolActivity {
  if (limit >= ACTIVITY_RESULT_DETAIL_BYTES) return tool;
  const bounded = boundedContent(tool.content ?? [], limit);
  const result = { ...tool, content: bounded.content, contentCut: tool.contentCut || bounded.cut };
  if (tool.title !== undefined) {
    const title = takeBytes(tool.title, limit);
    result.title = title.text;
    result.titleCut ||= title.cut;
  }
  if (tool.terminalBytes > limit) {
    const head = takeBytes(tool.terminalHead || tool.terminalSmall, Math.floor(limit * 0.75)).text;
    const tail = takeBytes(tool.terminalTail, Math.floor(limit * 0.25), true).text;
    result.terminalSmall = `${head}\n\n${tail}`;
    result.terminalBytes = Buffer.byteLength(result.terminalSmall);
    result.contentCut = true;
  }
  return result;
}

function serializeTool(tool: AcpToolActivity) {
  const { toolCallId, locations } = tool;
  const kind = kinds.find((value) => value === (tool.toolKind ?? "other"));
  const status = statuses.find((value) => value === tool.status);
  if (
    !toolCallId?.trim() ||
    !kind ||
    !status ||
    tool.unsupportedContent ||
    (tool.terminalReference && !tool.terminalBytes)
  )
    return;
  const content: ToolCallContent[] = [];
  for (const item of tool.content ?? []) {
    if (item.type === "content") content.push({ type: "content", content: { type: "text", text: item.text } });
    else if (item.type === "diff" && item.newText !== undefined && item.oldText !== undefined) {
      content.push({ type: "diff", path: item.path, oldText: item.oldText, newText: item.newText });
    } else return;
  }
  const over = tool.terminalBytes > ACTIVITY_RESULT_DETAIL_BYTES;
  if (tool.terminalBytes) {
    const text = over ? `${tool.terminalHead}\n\n${tool.terminalTail}` : tool.terminalSmall;
    content.push({ type: "content", content: { type: "text", text } });
  }
  const truncated = over || tool.contentCut || tool.titleCut || tool.locationsCut;
  return {
    sessionUpdate: "tool_call" as const,
    toolCallId,
    title: tool.title ?? "Tool",
    kind,
    status,
    ...(locations?.length ? { locations } : {}),
    ...(content.length > 0 ? { content } : {}),
    ...(truncated ? { _meta: { "me.voegele.acp": { truncated: true } } } : {}),
  };
}

export function activitySnapshot(events: readonly AcpActivity[]): ActivitySnapshot | undefined {
  const updates = [];
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type !== "tool") return;
    const update = serializeTool(event);
    if (!update || ids.has(update.toolCallId)) return;
    ids.add(update.toolCallId);
    updates.push(update);
  }
  if (updates.length > 0) return { protocolVersion: 1, updates };
}
