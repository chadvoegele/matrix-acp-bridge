import type { BridgeStateStore } from "./bridge-state.js";
import { matrixHtmlEditContentBytes, measureSessionField, type MatrixOutputRouting } from "./matrix-message-content.js";
import type { ConversationIdentity } from "./conversation-identity.js";
import type { SessionStore } from "./session-store.js";
import { isRecord } from "./object-validation.js";

export interface ConversationMetadataSnapshot {
  readonly version: 1;
  readonly revision: number;
  readonly status: "active" | "idle" | "unknown" | "rejected";
  readonly title: string;
  readonly summary: string;
}

const titleLimit = 80;
const summaryLimit = 180;

const snapshotOverhead = measureSessionField({
  version: 1,
  revision: Number.MAX_SAFE_INTEGER,
  status: "active",
  title: "",
  summary: "",
});

function measureJsonText(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

export function reserveSessionBytes(routing: MatrixOutputRouting, limit: number): number {
  if (!routing.threadRootEventId) return 0;
  const base = matrixHtmlEditContentBytes({ ...routing, body: "", formattedBody: "" });
  const worst = snapshotOverhead + measureJsonText("\u0000".repeat(titleLimit + summaryLimit));
  // Keep at least two thirds of a tight edit budget for the reply and its fallback.
  return Math.min(worst, Math.max(0, Math.floor((limit - base) / 3)));
}

function takeExcerpt(text: string, limit: number): string {
  let result = "";
  for (const point of text.trim()) {
    if (limit-- === 0) break;
    result += point;
  }
  return result.trimEnd();
}

function fitFields(title: string, summary: string, budget: number): [string, string] {
  const available = budget - snapshotOverhead;
  if (measureJsonText(title) + measureJsonText(summary) <= available) return [title, summary];
  const shortTitle = trimJsonText(title, available - measureJsonText([...summary][0] ?? ""));
  if (!shortTitle) return [title, summary];
  return [shortTitle, trimJsonText(summary, available - measureJsonText(shortTitle))];
}

function trimJsonText(text: string, bytes: number): string {
  let result = "";
  for (const point of text) {
    bytes -= measureJsonText(point);
    if (bytes < 0) break;
    result += point;
  }
  return result.trimEnd();
}

function getPromptTitle(prompt: string): string {
  return takeExcerpt(prompt.trimStart().split(/\r|\n/u, 1)[0] ?? "", titleLimit) || "Untitled conversation";
}

export function createRejectedSnapshot(prompt: string, reason: string): ConversationMetadataSnapshot {
  return Object.freeze({
    version: 1,
    revision: 1,
    status: "rejected",
    title: getPromptTitle(prompt),
    summary: takeExcerpt(reason, summaryLimit),
  });
}

export function isStoredSnapshot(value: unknown): value is ConversationMetadataSnapshot {
  return (
    isRecord(value) &&
    Object.keys(value).length === 5 &&
    value.version === 1 &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision > 0 &&
    (value.status === "active" || value.status === "idle" || value.status === "unknown") &&
    typeof value.title === "string" &&
    !!value.title.trim() &&
    [...value.title].length <= titleLimit &&
    typeof value.summary === "string" &&
    !!value.summary.trim() &&
    [...value.summary].length <= summaryLimit
  );
}

interface ThreadStorage {
  readonly sessions: SessionStore;
  readonly state: BridgeStateStore | undefined;
  readonly loadSession: boolean;
  readonly onFailure: () => void;
}

/** One thread, independent of whether the agent can reload its ACP session. */
export class ConversationMetadata {
  #current: ConversationMetadataSnapshot | undefined;

  #onChange: (() => void) | undefined;

  static open(
    identity: Extract<ConversationIdentity, { kind: "thread" }>,
    routing: MatrixOutputRouting,
    limit: number,
    { sessions, state, loadSession, onFailure }: ThreadStorage,
  ): ConversationMetadata {
    const previous = state?.getConversationRecord(identity) ?? sessions.getConversationRecord(identity);
    return new ConversationMetadata(
      previous?.kind === "thread" ? previous.snapshot : undefined,
      async (snapshot) => {
        try {
          const sessionId = sessions.getConversationRecord(identity)?.sessionId;
          sessions.setConversationRecord({ ...identity, snapshot, ...(sessionId ? { sessionId } : {}) });
          const durableId = loadSession ? (sessionId ?? state?.getConversationRecord(identity)?.sessionId) : undefined;
          await state?.setConversationRecord({ ...identity, snapshot, ...(durableId ? { sessionId: durableId } : {}) });
        } catch {
          onFailure();
        }
      },
      reserveSessionBytes(routing, limit),
    );
  }

  #ready = Promise.resolve();

  readonly #save: (snapshot: ConversationMetadataSnapshot) => Promise<void>;

  readonly #budget: number;

  constructor(
    previous: ConversationMetadataSnapshot | undefined,
    save: (snapshot: ConversationMetadataSnapshot) => Promise<void>,
    budget = Infinity,
  ) {
    this.#budget = budget;
    this.#current = previous;
    this.#save = save;
  }

  get current(): ConversationMetadataSnapshot | undefined {
    return this.#current;
  }

  onChange(listener: () => void): () => void {
    this.#onChange = listener;
    return () => {
      if (this.#onChange === listener) this.#onChange = undefined;
    };
  }

  async persisted(): Promise<ConversationMetadataSnapshot | undefined> {
    for (;;) {
      const snapshot = this.#current;
      await this.#ready;
      if (snapshot === this.#current) return snapshot;
    }
  }

  startTurn(prompt: string): Promise<void> {
    this.#change(
      "active",
      this.#current?.title ?? getPromptTitle(prompt),
      this.#current?.summary ?? takeExcerpt(`Prompt: ${prompt.trim()}`, summaryLimit),
    );
    return this.#ready;
  }

  finishTurn(pendingAnswer = ""): Promise<void> {
    if (this.#current?.status === "active") {
      this.updateAnswer(pendingAnswer);
      this.#change("idle", this.#current.title, this.#current.summary);
    }
    return this.#ready;
  }

  updateAnswer(text: string): void {
    const previous = this.#current;
    if (!previous || !text.trim()) return;
    this.#change(previous.status, previous.title, takeExcerpt(`Answer: ${text.trim()}`, summaryLimit));
  }

  updateTitle(title: string): void {
    const previous = this.#current;
    if (!previous || !title.trim()) return;
    this.#change(previous.status, takeExcerpt(title, titleLimit), previous.summary);
  }

  #change(status: ConversationMetadataSnapshot["status"], title: string, summary: string): void {
    const previous = this.#current;
    [title, summary] = fitFields(title, summary, this.#budget);
    if (previous?.status === status && previous.title === title && previous.summary === summary) return;
    const revision = (previous?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new RangeError("session revision exhausted");
    const snapshot = Object.freeze({ version: 1, revision, status, title, summary });
    this.#current = snapshot;
    this.#ready = this.#ready.then(() => this.#save(snapshot));
    this.#onChange?.();
  }
}
