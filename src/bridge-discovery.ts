import type { MatrixConfig } from "./config.js";
import type { MatrixSdkClientLike, MatrixSdkRoomLike } from "./matrix-client.js";
import { hasExactKeys, isRecord, numberProperty } from "./object-validation.js";

const advertisement = "me.voegele.acp.bridge";

export const powerLevels = "m.room.power_levels";

export interface DiscoveryState {
  getStateEvents(type: string, key: string): { getSender(): string | undefined; getContent(): unknown } | null;
  getMember(userId: string): { readonly powerLevel: number } | null;
}

function requiredPower(state: DiscoveryState): number {
  const levels = state.getStateEvents(powerLevels, "")?.getContent();
  const override = isRecord(levels) ? numberProperty(levels.events, advertisement) : undefined;
  return override ?? numberProperty(levels, "state_default") ?? 50;
}

type Report = (level: "info" | "warn", event: string, fields: Record<string, string | number>) => void;

/** Only outstanding changes need another attempt when room permissions change. */
export class BridgeDiscovery {
  readonly #pending = new Map<string, MatrixSdkRoomLike>();

  readonly #writing = new Set<string>();

  readonly #retry = new Set<string>();

  constructor(
    private readonly client: MatrixSdkClientLike,
    private readonly config: MatrixConfig,
    private readonly report: Report,
  ) {}

  start(): void {
    try {
      for (const room of this.client.getRooms?.() ?? []) {
        if (room.roomId === undefined) continue;
        this.#pending.set(room.roomId, room);
        this.reconcile(room.roomId);
      }
    } catch {
      this.report("warn", "bridge-discovery-failed", { action: "Check Matrix room sync and restart" });
    }
  }

  reconcile(roomId: string): void {
    const room = this.#pending.get(roomId);
    if (!room) return;
    if (this.#writing.has(roomId)) {
      this.#retry.add(roomId);
      return;
    }
    this.#writing.add(roomId);
    void this.#publish(roomId, room)
      .catch(() => {
        this.report("warn", "bridge-discovery-failed", { roomId, action: "Check Matrix connectivity and restart" });
      })
      .finally(() => {
        this.#writing.delete(roomId);
        if (this.#retry.delete(roomId)) this.reconcile(roomId);
      });
  }

  async #publish(roomId: string, room: MatrixSdkRoomLike): Promise<void> {
    const state = room.currentState;
    if (!state || !this.client.sendStateEvent || room.getMyMembership() !== "join") {
      this.#pending.delete(roomId);
      return;
    }
    const { userId, responseMode, allowedRooms, advertise } = this.config;
    const event = state.getStateEvents(advertisement, userId);
    const content = event?.getContent();
    const own = event?.getSender() === userId && isRecord(content);
    const publish = advertise !== false && allowedRooms.includes(roomId);
    const current =
      own &&
      hasExactKeys(content, ["version", "response_mode"]) &&
      content.version === 1 &&
      content.response_mode === responseMode;
    if (publish ? current : !own || Object.keys(content).length === 0) {
      this.#pending.delete(roomId);
      return;
    }

    const required = requiredPower(state);
    const power = state.getMember(userId)?.powerLevel ?? 0;
    const permission = {
      roomId,
      eventType: advertisement,
      required,
      action: "Ask a room admin to allow this state event; retry on power change or restart",
    };
    if (power < required) {
      this.report("warn", "bridge-discovery-denied", permission);
      return;
    }
    try {
      await this.client.sendStateEvent(
        roomId,
        advertisement,
        publish ? { version: 1, response_mode: responseMode } : {},
        userId,
      );
    } catch (error) {
      if (isRecord(error) && (error.httpStatus === 403 || error.errcode === "M_FORBIDDEN")) {
        this.report("warn", "bridge-discovery-denied", permission);
        return;
      }
      throw error;
    }
    this.#pending.delete(roomId);
    this.report("info", publish ? "bridge-advertised" : "bridge-withdrawn", { roomId });
  }
}
