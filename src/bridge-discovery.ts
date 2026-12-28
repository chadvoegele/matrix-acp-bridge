import type { MatrixConfig } from "./config.js";
import type { MatrixSdkClientLike } from "./matrix-client.js";
import { hasExactKeys, isRecord, numberProperty } from "./object-validation.js";

const advertisement = "me.voegele.acp.bridge";

export const powerLevels = "m.room.power_levels";

export interface RoomStateEvent {
  readonly type?: string;
  readonly state_key?: string;
  readonly sender?: string;
  readonly content?: unknown;
}

type RoomState = readonly RoomStateEvent[];
type Report = (level: "info" | "warn", event: string, fields: Record<string, string | number>) => void;

function getPublicationPower(state: RoomState, userId: string): { power: number; required: number } {
  const levels = state.find((event) => event.type === powerLevels && event.state_key === "")?.content;
  const create = state.find((event) => event.type === "m.room.create");
  const creation = create?.content;
  const creator = create?.sender === userId;
  const defaultStatePower = 50;
  const required =
    numberProperty(isRecord(levels) ? levels.events : undefined, advertisement) ??
    numberProperty(levels, "state_default") ??
    defaultStatePower;
  if (
    isRecord(creation) &&
    creation.room_version === "12" &&
    (creator || (Array.isArray(creation.additional_creators) && creation.additional_creators.includes(userId)))
  ) {
    return { power: Infinity, required };
  }
  if (!isRecord(levels)) return { power: creator ? 100 : 0, required };
  return { power: numberProperty(levels.users, userId) ?? numberProperty(levels, "users_default") ?? 0, required };
}

function getAdvertisementChange(
  state: RoomState,
  config: MatrixConfig,
  roomId: string,
): Record<string, unknown> | undefined {
  const event = state.find((candidate) => candidate.type === advertisement && candidate.state_key === config.userId);
  const content = event?.sender === config.userId && isRecord(event.content) ? event.content : {};
  if (!config.allowedRooms.includes(roomId)) {
    return Object.keys(content).length > 0 ? {} : undefined;
  }
  if (
    hasExactKeys(content, ["version", "response_mode"]) &&
    content.version === 1 &&
    content.response_mode === config.responseMode
  )
    return undefined;
  return { version: 1, response_mode: config.responseMode };
}

/** Only outstanding changes need another attempt when room permissions change. */
export class BridgeDiscovery {
  readonly #pending = new Map<string, "waiting" | "writing" | "retry">();

  constructor(
    private readonly client: MatrixSdkClientLike,
    private readonly config: MatrixConfig,
    private readonly report: Report,
  ) {}

  start(validated: ReadonlyMap<string, RoomState>): void {
    if (!this.client.sendStateEvent) return;
    for (const [roomId, state] of validated) this.#schedule(roomId, state);
    try {
      for (const room of this.client.getRooms?.() ?? []) {
        const id = room.roomId;
        if (!id || validated.has(id) || room.getMyMembership() !== "join") continue;
        // Sync identifies removed rooms; confirm current content before withdrawing.
        if (room.currentState?.getStateEvents(advertisement, this.config.userId)) this.#schedule(id);
      }
    } catch {
      this.report("warn", "bridge-discovery-failed", { action: "Check Matrix room sync and restart" });
    }
  }

  stop(): void {
    this.#pending.clear();
  }

  retry(roomId: string): void {
    const status = this.#pending.get(roomId);
    if (status === "waiting") this.#schedule(roomId);
    else if (status === "writing") this.#pending.set(roomId, "retry");
  }

  #schedule(roomId: string, initial?: RoomState): void {
    this.#pending.set(roomId, "writing");
    void this.#publish(roomId, initial)
      .catch((error: unknown) => {
        if (!this.#pending.has(roomId)) return;
        this.report("warn", "bridge-discovery-failed", {
          roomId,
          ...(isRecord(error) && typeof error.httpStatus === "number" ? { httpStatus: error.httpStatus } : {}),
          action: "Check Matrix connectivity and restart",
        });
      })
      .finally(() => {
        const status = this.#pending.get(roomId);
        if (status === "retry") this.#schedule(roomId);
        else if (status === "writing") this.#pending.set(roomId, "waiting");
      });
  }

  async #publish(roomId: string, initial?: RoomState): Promise<void> {
    const state = initial ?? (await this.client.roomState?.(roomId));
    if (!this.#pending.has(roomId)) return;
    if (!state || !this.client.sendStateEvent || this.client.getRoom(roomId)?.getMyMembership() !== "join") {
      this.#pending.delete(roomId);
      return;
    }
    const content = getAdvertisementChange(state, this.config, roomId);
    if (!content) {
      this.#pending.delete(roomId);
      return;
    }
    const { userId } = this.config;
    const { power, required } = getPublicationPower(state, userId);
    const denied = {
      roomId,
      eventType: advertisement,
      required,
      action: "Ask a room admin to allow this state event; retry on power change or restart",
    };
    if (power < required) {
      this.report("warn", "bridge-discovery-denied", denied);
      return;
    }
    try {
      await this.client.sendStateEvent(roomId, advertisement, content, userId);
    } catch (error) {
      if (isRecord(error) && (error.httpStatus === 403 || error.errcode === "M_FORBIDDEN")) {
        this.report("warn", "bridge-discovery-denied", denied);
        return;
      }
      throw error;
    }
    this.#pending.delete(roomId);
    this.report("info", content.version ? "bridge-advertised" : "bridge-withdrawn", { roomId });
  }
}
