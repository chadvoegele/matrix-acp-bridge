import type { ToolCall, ToolKind, ToolCallStatus } from "@agentclientprotocol/sdk";
import { boundContent, boundTerminal, type AcpActivity, type DisplayToolCall } from "./acp-activity.js";
import { takeBytes } from "./bounded-text.js";

const kinds = new Set<string>([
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
] satisfies ToolKind[]);
const statuses = new Set<string>(["pending", "in_progress", "completed", "failed"] satisfies ToolCallStatus[]);

type PublishedToolCall = DisplayToolCall & ToolCall;

export interface ActivitySnapshot {
  readonly protocolVersion: 1;
  readonly updates: readonly PublishedToolCall[];
}

function isPublishable(call: DisplayToolCall): call is PublishedToolCall {
  return (
    Boolean(call.toolCallId.trim()) &&
    kinds.has(call.kind) &&
    statuses.has(call.status) &&
    !call.content?.some(
      (block) => block.type === "diff" && (block.oldText === undefined || block.newText === undefined),
    )
  );
}

/** Shrink the source of all three representations together when an existing card grows. */
function limitToolDetail(call: DisplayToolCall, limit: number): DisplayToolCall {
  const title = takeBytes(call.title, limit);
  const result = { ...call, title: title.text };
  let cut = title.cut;
  if (call.locations) {
    let left = limit;
    result.locations = [];
    for (const location of call.locations) {
      const path = takeBytes(location.path, left);
      if (path.cut) {
        cut = true;
        break;
      }
      result.locations.push(location);
      left -= Buffer.byteLength(location.path);
    }
  }
  if (call.content) {
    const single = call.content.length === 1 ? call.content[0] : undefined;
    if (call.kind === "execute" && single?.type === "content" && Buffer.byteLength(single.content.text) > limit) {
      result.content = [
        { type: "content", content: { type: "text", text: boundTerminal(single.content.text, limit) } },
      ];
      cut = true;
    } else {
      const bounded = boundContent(call.content, limit);
      result.content = bounded.content;
      cut ||= bounded.cut;
    }
  }
  if (cut) result._meta = { "me.voegele.acp": { truncated: true } };
  return result;
}

export function createActivitySnapshot(events: readonly AcpActivity[], limit?: number): ActivitySnapshot | undefined {
  const updates: PublishedToolCall[] = [];
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type !== "tool") return;
    const call = limit === undefined ? event.call : limitToolDetail(event.call, limit);
    if (!isPublishable(call) || ids.has(call.toolCallId)) return;
    ids.add(call.toolCallId);
    updates.push(call);
  }
  if (updates.length > 0) return { protocolVersion: 1, updates };
}
