import type { ActivitySnapshot } from "./activity-snapshot.js";
import type { SessionSnapshot } from "./session-snapshot.js";
import { MATRIX_HTML_FORMAT } from "./matrix-markdown.js";
import type { ThreadRoutingMetadata } from "./conversation-identity.js";
import { isValidMatrixEventId } from "./matrix-validation.js";

export interface MatrixOutputRouting extends ThreadRoutingMetadata {
  /** The thread reply target for m.in_reply_to.event_id; defaults to the root when unavailable. */
  readonly threadInReplyToEventId?: string;
  readonly snapshot?: SessionSnapshot;
}

export interface MatrixThreadRelation {
  readonly rel_type: "m.thread";
  readonly event_id: string;
  readonly "m.in_reply_to": { readonly event_id: string };
  readonly is_falling_back: true;
}

export interface MatrixTextMessageContent {
  readonly msgtype: "m.text";
  readonly body: string;
  readonly "m.relates_to"?: MatrixThreadRelation;
}

export interface MatrixHtmlBody {
  readonly activity?: ActivitySnapshot;
  readonly body: string;
  readonly formattedBody: string;
}

/** The reply target is separate from the thread root and marked is_falling_back: true for compatibility. */
export function matrixThreadRelation(routing: MatrixOutputRouting): MatrixThreadRelation | undefined {
  const { threadRootEventId, threadInReplyToEventId } = routing;
  if (threadRootEventId === undefined) {
    if (threadInReplyToEventId !== undefined) throw new TypeError("thread fallback requires a thread root");
    return;
  }
  if (
    !isValidMatrixEventId(threadRootEventId) ||
    (threadInReplyToEventId !== undefined && !isValidMatrixEventId(threadInReplyToEventId))
  ) {
    throw new TypeError("thread routing requires valid Matrix event IDs");
  }
  return {
    rel_type: "m.thread",
    event_id: threadRootEventId,
    "m.in_reply_to": { event_id: threadInReplyToEventId ?? threadRootEventId },
    is_falling_back: true,
  };
}

export function matrixTextContent(body: string, routing: MatrixOutputRouting = {}): MatrixTextMessageContent {
  const relation = matrixThreadRelation(routing);
  return { msgtype: "m.text", body, ...(relation === undefined ? {} : { "m.relates_to": relation }) };
}

/** Build the exact wire content used for both delivery and byte accounting. */
export function matrixHtmlContent(
  message: MatrixHtmlBody & MatrixOutputRouting,
  targetEventId?: string,
): Readonly<Record<string, unknown>> {
  const newContent = {
    ...matrixTextContent(message.body, message),
    format: MATRIX_HTML_FORMAT,
    formatted_body: message.formattedBody,
    ...(message.threadRootEventId && message.activity ? { "me.voegele.acp.activity": message.activity } : {}),
    ...(message.threadRootEventId && message.snapshot ? { "me.voegele.acp.session": message.snapshot } : {}),
  } as const;
  return targetEventId === undefined
    ? newContent
    : {
        msgtype: newContent.msgtype,
        body: `* ${message.body}`,
        format: newContent.format,
        formatted_body: `* ${message.formattedBody}`,
        "m.new_content": newContent,
        "m.relates_to": { rel_type: "m.replace", event_id: targetEventId },
      };
}

export function matrixHtmlContentBytes(message: MatrixHtmlBody & MatrixOutputRouting, targetEventId?: string): number {
  return Buffer.byteLength(JSON.stringify(matrixHtmlContent(message, targetEventId)), "utf8");
}

/** Direct replies are packed after enrichment; live edits already have their final body. */
export function replySession(
  routing: MatrixOutputRouting,
  snapshot: SessionSnapshot | undefined,
  limit: number,
  rendered?: MatrixHtmlBody,
  targetEventId?: string,
): Pick<MatrixOutputRouting, "snapshot"> {
  if (!routing.threadRootEventId || !snapshot) return {};
  const body = rendered ?? { body: "", formattedBody: "<p></p>" };
  const bytes = matrixHtmlContentBytes({ ...body, ...routing, snapshot }, targetEventId);
  return bytes <= limit ? { snapshot } : {};
}

const maximumSnapshot: SessionSnapshot = {
  version: 1,
  revision: Number.MAX_SAFE_INTEGER,
  status: "rejected",
  title: "\u0000".repeat(80),
  summary: "\u0000".repeat(180),
};

export function reservedSessionBytes(routing: MatrixOutputRouting, limit: number): number {
  if (!routing.threadRootEventId) return 0;
  const empty = { ...routing, body: "", formattedBody: "" };
  const base = matrixHtmlEditContentBytes(empty);
  const worst = matrixHtmlEditContentBytes({ ...empty, snapshot: maximumSnapshot }) - base;
  return Math.min(worst, Math.max(0, Math.floor((limit - base) / 3)));
}

/** Reserve the edit envelope before its target event ID is known. */
export function matrixHtmlEditContentBytes(message: MatrixHtmlBody & MatrixOutputRouting): number {
  return matrixHtmlContentBytes(message, `$${"x".repeat(254)}`);
}
