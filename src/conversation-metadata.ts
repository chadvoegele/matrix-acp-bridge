import { matrixHtmlEditContentBytes, measureSessionField, type MatrixOutputRouting } from "./matrix-message-content.js";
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

export function isSessionSnapshot(value: unknown): value is ConversationMetadataSnapshot {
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

/** One thread, independent of whether the agent can reload its ACP session. */
export class ConversationMetadata {
  #current: ConversationMetadataSnapshot | undefined;

  #onChange: (() => void) | undefined;

  readonly #budget: number;

  constructor(budget = Infinity) {
    this.#budget = budget;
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

  startTurn(prompt: string, recovered?: ConversationMetadataSnapshot): void {
    const previous = this.#current ?? recovered;
    this.#change(
      "active",
      previous?.title ?? getPromptTitle(prompt),
      previous?.summary ?? takeExcerpt(`Prompt: ${prompt.trim()}`, summaryLimit),
      previous?.revision,
    );
  }

  finishTurn(pendingAnswer = ""): void {
    if (this.#current?.status !== "active") return;
    this.updateAnswer(pendingAnswer);
    if (this.#current) this.#change("idle", this.#current.title, this.#current.summary);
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

  #change(
    status: ConversationMetadataSnapshot["status"],
    title: string,
    summary: string,
    revision = this.#current?.revision ?? 0,
  ): void {
    const previous = this.#current;
    [title, summary] = fitFields(title, summary, this.#budget);
    if (previous?.status === status && previous.title === title && previous.summary === summary) return;
    if (revision === Number.MAX_SAFE_INTEGER) {
      this.#current = undefined;
      return;
    }
    this.#current = Object.freeze({ version: 1, revision: revision + 1, status, title, summary });
    this.#onChange?.();
  }
}
