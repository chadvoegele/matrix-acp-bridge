import { isRecord } from "./object-validation.js";

export interface SessionSnapshot {
  readonly version: 1;
  readonly revision: number;
  readonly status: "active" | "idle" | "unknown" | "rejected";
  readonly title: string;
  readonly summary: string;
}

function excerpt(text: string, limit: number): string {
  let result = "";
  for (const point of text.trim()) {
    if (limit-- === 0) break;
    result += point;
  }
  return result.trimEnd();
}

function fitFields(title: string, summary: string, budget: number): [string, string] {
  const cost = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
  const overhead =
    Buffer.byteLength(
      JSON.stringify({
        "me.voegele.acp.session": {
          version: 1,
          revision: Number.MAX_SAFE_INTEGER,
          status: "active",
          title: "",
          summary: "",
        },
      }),
    ) - 1;
  const available = budget - overhead;
  if (cost(title) + cost(summary) <= available) return [title, summary];
  const trim = (text: string, bytes: number) => {
    let result = "";
    for (const point of text) {
      bytes -= cost(point);
      if (bytes < 0) break;
      result += point;
    }
    return result.trimEnd();
  };
  const shortTitle = trim(title, available - cost([...summary][0] ?? ""));
  if (!shortTitle) return [title, summary];
  return [shortTitle, trim(summary, available - cost(shortTitle))];
}

function promptTitle(prompt: string): string {
  return excerpt(prompt.trimStart().split(/\r|\n/u, 1)[0] ?? "", 80) || "Untitled conversation";
}

export function rejectedSnapshot(prompt: string, reason: string): SessionSnapshot {
  return { version: 1, revision: 1, status: "rejected", title: promptTitle(prompt), summary: excerpt(reason, 180) };
}

export function isStoredSnapshot(value: unknown): value is SessionSnapshot {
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
    [...value.title].length <= 80 &&
    typeof value.summary === "string" &&
    !!value.summary.trim() &&
    [...value.summary].length <= 180
  );
}

/** One thread, independent of whether the agent can reload its ACP session. */
export class ThreadSnapshots {
  #current: SessionSnapshot | undefined;

  #explicitSummary = false;

  #ready = Promise.resolve();

  readonly #save: (snapshot: SessionSnapshot) => Promise<void>;

  readonly #budget: number;

  constructor(
    previous: SessionSnapshot | undefined,
    save: (snapshot: SessionSnapshot) => Promise<void>,
    budget = Infinity,
  ) {
    this.#budget = budget;
    this.#current = previous;
    this.#save = save;
  }

  get current(): SessionSnapshot | undefined {
    return this.#current;
  }

  get ready(): Promise<void> {
    return this.#ready;
  }

  start(prompt: string): void {
    this.#explicitSummary = false;
    this.#change(
      "active",
      this.#current?.title ?? promptTitle(prompt),
      this.#current?.summary ?? excerpt(`Prompt: ${prompt.trim()}`, 180),
    );
  }

  finish(): void {
    const previous = this.#current;
    if (previous) this.#change("idle", previous.title, previous.summary);
  }

  answer(text: string): void {
    const previous = this.#current;
    if (!previous || this.#explicitSummary || !text.trim()) return;
    this.#change(previous.status, previous.title, excerpt(`Answer: ${text.trim()}`, 180));
  }

  metadata(title?: string, summary?: string): void {
    const previous = this.#current;
    if (!previous) return;
    if (summary?.trim()) this.#explicitSummary = true;
    this.#change(
      previous.status,
      excerpt(title ?? "", 80) || previous.title,
      excerpt(summary ?? "", 180) || previous.summary,
    );
  }

  #change(status: SessionSnapshot["status"], title: string, summary: string): void {
    const previous = this.#current;
    [title, summary] = fitFields(title, summary, this.#budget);
    if (previous?.status === status && previous.title === title && previous.summary === summary) return;
    const revision = (previous?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new RangeError("session revision exhausted");
    this.#current = Object.freeze({ version: 1, revision, status, title, summary });
    this.#ready = this.#save(this.#current);
  }
}
