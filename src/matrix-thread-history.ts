import { Direction, MatrixEvent, type IEvent, type MatrixClient } from "matrix-js-sdk";
import { Feature, ServerSupport } from "matrix-js-sdk/lib/feature.js";
import type { Clock, TimerHandle } from "./clock.js";
import type { MatrixConfig } from "./config.js";
import { isSessionSnapshot, type ConversationMetadataSnapshot } from "./conversation-metadata.js";
import { isValidMatrixEventId } from "./matrix-validation.js";
import { isRecord } from "./object-validation.js";

export type ThreadHistoryClient = Pick<
  MatrixClient,
  "canSupport" | "fetchRelations" | "fetchRoomEvent" | "decryptEventIfNeeded"
>;

type HistoryConfig = Pick<MatrixConfig, "userId" | "encryption">;

interface ThreadMessage {
  readonly target?: string;
  readonly snapshot?: ConversationMetadataSnapshot;
}

function isText(content: unknown): content is Record<string, unknown> {
  return isRecord(content) && content.msgtype === "m.text" && typeof content.body === "string";
}

async function readMessage(
  client: ThreadHistoryClient,
  config: HistoryConfig,
  roomId: string,
  rootId: string,
  raw: Partial<IEvent>,
): Promise<ThreadMessage | undefined> {
  if (
    raw.room_id !== roomId ||
    raw.sender !== config.userId ||
    raw.state_key !== undefined ||
    !isValidMatrixEventId(raw.event_id) ||
    raw.event_id === rootId ||
    raw.unsigned?.redacted_because
  )
    return;
  const relation = raw.content?.["m.relates_to"];
  if (!relation || !isValidMatrixEventId(relation.event_id)) return;
  const edit = relation.rel_type === "m.replace";
  if (edit && relation.event_id === rootId) return;
  if (!edit && (relation.rel_type !== "m.thread" || relation.event_id !== rootId)) return;
  const encrypted = config.encryption === "required";
  if (raw.type !== (encrypted ? "m.room.encrypted" : "m.room.message")) return;

  // Detached events avoid cached replacements and never feed history back into sync intake.
  const event = new MatrixEvent(raw);
  if (encrypted) {
    await client.decryptEventIfNeeded(event);
    if (event.isDecryptionFailure() || !event.getClearContent()) throw new Error("Thread history key unavailable");
  }
  const content = event.getOriginalContent<unknown>();
  if (event.getType() !== "m.room.message" || !isText(content)) return;
  const clearRelation = content["m.relates_to"];
  if (
    clearRelation !== undefined &&
    (!isRecord(clearRelation) ||
      clearRelation.rel_type !== relation.rel_type ||
      clearRelation.event_id !== relation.event_id)
  )
    return;
  const reply = edit ? content["m.new_content"] : content;
  if (!isText(reply)) return;
  if (edit) {
    const thread = reply["m.relates_to"];
    if (!isRecord(thread) || thread.rel_type !== "m.thread" || thread.event_id !== rootId) return;
  }
  const snapshot = reply["me.voegele.acp.session"];
  return {
    ...(edit ? { target: relation.event_id } : {}),
    ...(isSessionSnapshot(snapshot) ? { snapshot } : {}),
  };
}

/** Only a complete, empty search permits starting a new revision sequence. */
async function readPage(
  client: ThreadHistoryClient,
  config: HistoryConfig,
  roomId: string,
  rootId: string,
  signal: AbortSignal,
) {
  const limit = 10;
  const maxTargets = 2;
  const support = client.canSupport.get(Feature.RelationsRecursion);
  if (support === undefined || support === ServerSupport.Unsupported)
    throw new Error("Recursive relations unavailable");
  const page = await client.fetchRelations(roomId, rootId, null, null, {
    dir: Direction.Backward,
    recurse: true,
    limit,
  });
  const messages = new Map<string, ThreadMessage | undefined>();
  for (const raw of page.chunk.slice(0, limit)) {
    signal.throwIfAborted();
    messages.set(raw.event_id, await readMessage(client, config, roomId, rootId, raw));
  }

  let newest: ConversationMetadataSnapshot | undefined;
  const unresolved = new Map<string, ConversationMetadataSnapshot>();
  for (const message of messages.values()) {
    if (!message?.snapshot || message.snapshot.revision <= (newest?.revision ?? 0)) continue;
    const { target, snapshot } = message;
    if (target && !messages.has(target)) {
      if (snapshot.revision > (unresolved.get(target)?.revision ?? 0)) unresolved.set(target, snapshot);
      continue;
    }
    if (target) {
      const original = messages.get(target);
      if (!original || original.target) continue;
    }
    newest = snapshot;
  }

  // Spend the lookup budget only on edits that could beat the best verified revision.
  const edits = [...unresolved].sort(([, a], [, b]) => b.revision - a.revision);
  for (const [index, [target, snapshot]] of edits.entries()) {
    if (snapshot.revision <= (newest?.revision ?? 0)) break;
    if (index >= maxTargets) throw new Error("Thread edit lookup limit reached");
    signal.throwIfAborted();
    const raw = await client.fetchRoomEvent(roomId, target);
    if (raw.event_id !== target) throw new Error("Unexpected thread edit target");
    signal.throwIfAborted();
    const original = await readMessage(client, config, roomId, rootId, raw);
    if (!original || original.target) continue;
    return original.snapshot && original.snapshot.revision > snapshot.revision ? original.snapshot : snapshot;
  }
  if (!newest && (page.next_batch || page.chunk.length > limit)) throw new Error("Thread history incomplete");
  return newest;
}

export class MatrixThreadHistory {
  #active = 0;

  constructor(
    private readonly config: HistoryConfig,
    private readonly clock: Clock,
  ) {}

  async recover(
    client: ThreadHistoryClient,
    roomId: string,
    rootId: string,
  ): Promise<ConversationMetadataSnapshot | undefined> {
    const maximumConcurrent = 4;
    const timeoutMs = 1500;
    if (this.#active >= maximumConcurrent) throw new Error("Thread history busy");
    const controller = new AbortController();
    let timer: TimerHandle;
    const timeout = new Promise<never>((_, reject) => {
      timer = this.clock.setTimeout(() => {
        controller.abort();
        reject(new Error("Thread history timed out"));
      }, timeoutMs);
    });
    // A timed-out SDK request still occupies its slot until it settles.
    this.#active++;
    const lookup = readPage(client, this.config, roomId, rootId, controller.signal).finally(() => {
      this.#active--;
      this.clock.clearTimeout(timer);
    });
    return Promise.race([lookup, timeout]);
  }
}
