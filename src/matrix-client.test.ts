import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openBridgeStateStore } from "./bridge-state.js";
import { systemClock } from "./clock.js";
import { MatrixSyncCoordinator } from "./sync-coordinator.js";

import { createClient as createMatrixSdkClient, MemoryStore as MatrixSdkMemoryStore } from "matrix-js-sdk";
import {
  MatrixAdapterError,
  MatrixClientAdapterImpl,
  assertMatrixIdentity,
  classifyMatrixError,
  createMatrixClientAdapter,
  createMatrixCryptoAdapter,
  matrixHtml,
  type MatrixClientCreateOptions,
  type MatrixSdkClientLike,
  type MatrixSdkEventLike,
  type MatrixSdkRoomLike,
} from "./matrix-client.js";
import { DEFAULT_LIMITS, type BridgeConfig, type MatrixConfig } from "./config.js";
import { matrixHtmlContent, matrixHtmlContentBytes, matrixThreadRelation } from "./matrix-message-content.js";
import type { DiagnosticFields, DiagnosticSink } from "./diagnostics.js";
import type { CryptoStatePaths } from "./crypto-contracts.js";
import type { InboundMatrixEvent, MatrixSyncBatch } from "./matrix-client.js";
import { renderMatrixResponse, RESPONSE_TEXT } from "./response-rendering.js";
import { renderMatrixText, renderMatrixTextChunks } from "./matrix-text-rendering.js";
import type { MatrixHtmlBody } from "./matrix-message-content.js";
import type { MatrixSafeHtml } from "./matrix-html.js";
import type { RenderedMatrixPart } from "./response-rendering.js";

const ROOM_ID = "!room:example.org";
const OTHER_ROOM_ID = "!other:example.org";
const BRIDGE_USER_ID = "@bridge:example.org";
const ALICE = "@alice:example.org";

const SDK_EVENT = "event";
const SDK_TIMELINE = "Room.timeline";
const SDK_SYNC = "sync";
const SDK_MY_MEMBERSHIP = "Room.myMembership";
const SDK_ROOM_STATE = "RoomState.events";
const SDK_MEMBER_MEMBERSHIP = "RoomMember.membership";

const CONFIG: MatrixConfig = {
  homeserver: "https://matrix.example.org",
  userId: BRIDGE_USER_ID,
  deviceId: "BRIDGE-DEVICE",
  accessTokenFile: "/private/matrix-token",
  allowedRooms: [ROOM_ID],
  allowedSenders: [ALICE],
  encryption: "disabled",
  responseMode: "room",
  defaultMessageDelivery: "prompt",
  agentTextFlushBytes: 2048,
  agentTextQuietMs: 750,
  agentTextMaxIntervalMs: 2000,
};

const REQUIRED_CONFIG: MatrixConfig = {
  ...CONFIG,
  encryption: "required",
  responseMode: "room",
};

const CONFIG_WITH_INITIAL_LIMIT: BridgeConfig = {
  stateDir: "/private/state",
  matrix: CONFIG,
  acp: { cwd: "/private/cwd" },
  limits: { ...DEFAULT_LIMITS, initialSyncTimelineLimit: 7 },
};

type Listener = (...args: unknown[]) => void;

class FakeSdkClient implements MatrixSdkClientLike {
  readonly listeners = new Map<string, Set<Listener>>();

  readonly rooms = new Map<string, MatrixSdkRoomLike>();

  readonly sent: Array<{
    readonly roomId: string;
    readonly content: Readonly<Record<string, unknown>>;
    readonly transactionId: string | undefined;
  }> = [];

  readonly typing: Array<{
    readonly roomId: string;
    readonly isTyping: boolean;
    readonly timeoutMs: number;
  }> = [];

  readonly receipts: Array<{
    readonly event: unknown;
    readonly receiptType: string | undefined;
    readonly unthreaded: boolean | undefined;
  }> = [];

  whoamiResponse: unknown = {
    user_id: BRIDGE_USER_ID,
    device_id: "BRIDGE-DEVICE",
  };

  whoamiError: unknown;

  startError: unknown;

  sendError: unknown;

  startClientAction: (() => void | Promise<void>) | undefined;

  startClientOptions: { readonly initialSyncLimit?: number } | undefined;

  startCalls = 0;

  stopCalls = 0;

  joinedRoomsOverride: readonly string[] | undefined;

  roomStateOverride: readonly { readonly type?: string }[] | undefined;

  cryptoInitOptions:
    | {
        readonly useIndexedDB?: boolean;
        readonly cryptoDatabasePrefix?: string;
      }
    | undefined = undefined;

  cryptoInitialized = false;

  ownDeviceKeys: unknown = {
    ed25519: "ed25519-public",
    curve25519: "curve25519-public",
  };

  encryptionEnabledInRoom = true;

  verificationRequest: unknown;

  verificationRequests: readonly unknown[] = [];

  on(event: string, listener: Listener): void {
    let listeners = this.listeners.get(event);
    if (listeners === undefined) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener);
  }

  off(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }

  async whoami(): Promise<unknown> {
    if (this.whoamiError !== undefined) {
      throw this.whoamiError;
    }
    return this.whoamiResponse;
  }

  async startClient(options?: { readonly initialSyncLimit?: number }): Promise<void> {
    this.startCalls += 1;
    this.startClientOptions = options;
    if (this.startError !== undefined) {
      throw this.startError;
    }
    await this.startClientAction?.();
  }

  stopClient(): void {
    this.stopCalls += 1;
  }

  async initRustCrypto(options?: {
    readonly useIndexedDB?: boolean;
    readonly cryptoDatabasePrefix?: string;
  }): Promise<void> {
    this.cryptoInitOptions = options;
    this.cryptoInitialized = true;
  }

  getCrypto():
    | {
        getOwnDeviceKeys(): Promise<unknown>;
        isEncryptionEnabledInRoom(roomId: string): Promise<boolean>;
        requestDeviceVerification?(userId: string, deviceId: string): Promise<unknown>;
        getVerificationRequestsToDeviceInProgress?(userId: string): readonly unknown[];
      }
    | undefined {
    if (!this.cryptoInitialized) {
      return undefined;
    }
    return {
      getOwnDeviceKeys: async () => this.ownDeviceKeys,
      isEncryptionEnabledInRoom: async (_roomId: string) => this.encryptionEnabledInRoom,
      requestDeviceVerification: async (_userId: string, _deviceId: string) => this.verificationRequest,
      getVerificationRequestsToDeviceInProgress: (_userId: string) => this.verificationRequests,
    };
  }

  getRoom(roomId: string): MatrixSdkRoomLike | null {
    return this.rooms.get(roomId) ?? null;
  }

  async getJoinedRooms(): Promise<{
    readonly joined_rooms: readonly string[];
  }> {
    return { joined_rooms: this.joinedRoomsOverride ?? [...this.rooms.keys()] };
  }

  async roomState(_roomId: string): Promise<readonly { readonly type?: string }[]> {
    return this.roomStateOverride ?? [];
  }

  async sendMessage(
    roomId: string,
    content: Readonly<Record<string, unknown>>,
    transactionId?: string,
  ): Promise<{ event_id: string }> {
    this.sent.push({ roomId, content, transactionId });
    if (this.sendError !== undefined) {
      throw this.sendError;
    }
    return { event_id: "$sent:example.org" };
  }

  async sendTyping(roomId: string, isTyping: boolean, timeoutMs: number): Promise<void> {
    this.typing.push({ roomId, isTyping, timeoutMs });
  }

  async sendReadReceipt(event: unknown, receiptType?: string, unthreaded?: boolean): Promise<void> {
    this.receipts.push({ event, receiptType, unthreaded });
  }
}

function room(roomId = ROOM_ID, membership = "join", encrypted = false): MatrixSdkRoomLike {
  return {
    roomId,
    getMyMembership: () => membership,
    hasEncryptionStateEvent: () => encrypted,
  };
}

class RustVerificationRequestDouble {
  readonly otherUserId = "@trusted:example.org";

  readonly otherDeviceId = "TRUSTED01";

  readonly initiatedByMe = true;

  phase = 2;

  readonly listeners = new Map<string, Set<() => void>>();

  methodsRead = false;

  acceptCalls = 0;

  get methods(): never {
    this.methodsRead = true;
    throw new Error("not implemented");
  }

  otherPartySupportsMethod(method: string): boolean {
    return this.phase >= 3 && method === "m.sas.v1";
  }

  async accept(): Promise<void> {
    this.acceptCalls += 1;
    this.phase = 3;
    this.emit("change");
  }

  on(event: string, listener: () => void): void {
    let listeners = this.listeners.get(event);
    if (listeners === undefined) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener);
  }

  off(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener();
    }
  }
}

interface EventOptions {
  readonly roomId?: string;
  readonly eventId?: string;
  readonly sender?: string;
  readonly type?: string;
  readonly content?: Readonly<Record<string, unknown>>;
  readonly encrypted?: boolean;
  readonly redacted?: boolean;
  readonly clearContent?: unknown;
  readonly stateKey?: string;
}

function event(options: EventOptions = {}): MatrixSdkEventLike {
  const values = {
    roomId: ROOM_ID,
    eventId: "$event:example.org",
    sender: ALICE,
    type: "m.room.message",
    content: { msgtype: "m.text", body: "hello" },
    encrypted: false,
    redacted: false,
    clearContent: null,
    ...options,
  };
  return {
    getRoomId: () => values.roomId,
    getId: () => values.eventId,
    getSender: () => values.sender,
    getType: () => values.type,
    getContent: () => values.content,
    isEncrypted: () => values.encrypted,
    isRedacted: () => values.redacted,
    getClearContent: () => values.clearContent,
    getStateKey: () => values.stateKey,
  };
}

function readyClient(): FakeSdkClient {
  const client = new FakeSdkClient();
  client.rooms.set(ROOM_ID, room());
  client.startClientAction = () => {
    client.emit(SDK_SYNC, "PREPARED", null, {
      nextSyncToken: "initial-cursor",
    });
  };
  return client;
}

const discoveryType = "me.voegele.acp.bridge";
const threadAd = { version: 1, response_mode: "thread" };

function discoveryClient() {
  const sdk = readyClient();
  const ads = new Map<string, MatrixSdkEventLike>();
  const writes: unknown[][] = [];
  const settings = { power: 0, levels: {} as Record<string, unknown>, forbidden: false };
  const client = Object.assign(sdk, {
    getRooms: () =>
      [...sdk.rooms.keys()].map((roomId) => ({
        ...room(roomId),
        currentState: {
          getStateEvents: (type: string, key: string) =>
            type === discoveryType && key === BRIDGE_USER_ID ? ads.get(roomId) : null,
        },
      })),
    async roomState(roomId: string) {
      const ad = ads.get(roomId);
      return [
        {
          type: "m.room.power_levels",
          state_key: "",
          content: { users: { [BRIDGE_USER_ID]: settings.power }, ...settings.levels },
        },
        ...(ad
          ? [{ type: discoveryType, state_key: BRIDGE_USER_ID, sender: ad.getSender()!, content: ad.getContent() }]
          : []),
      ];
    },
    async sendStateEvent(...args: unknown[]) {
      writes.push(args);
      if (settings.forbidden) throw Object.assign(new Error("private"), { httpStatus: 403 });
    },
  });
  return { client, settings, ads, writes };
}

void test("daemon automatically advertises allowed rooms and reconciles routing on startup, except during crypto setup", async () => {
  const scenarios: Array<{
    existing?: Record<string, unknown> | undefined;
    expected?: Record<string, unknown> | undefined;
    sender?: string;
    mode?: MatrixConfig["responseMode"];
    intakeEnabled?: boolean;
  }> = [
    { existing: undefined, expected: threadAd },
    { existing: threadAd, expected: undefined },
    { existing: threadAd, sender: ALICE, expected: threadAd },
    { existing: threadAd, mode: "room", expected: { version: 1, response_mode: "room" } },
    { existing: {}, expected: threadAd },
    { existing: undefined, intakeEnabled: false, expected: undefined },
  ];
  for (const { existing, expected, sender = BRIDGE_USER_ID, mode = "thread", intakeEnabled = true } of scenarios) {
    const { client, settings, ads, writes } = discoveryClient();
    settings.power = 50;
    if (existing) ads.set(ROOM_ID, event({ sender, content: existing }));
    const adapter = createMatrixClientAdapter({ ...CONFIG, responseMode: mode }, "token", { client });
    await adapter.start({ intakeEnabled });
    await adapter.stop();
    assert.deepEqual(writes, expected ? [[ROOM_ID, discoveryType, expected, BRIDGE_USER_ID]] : []);
  }
});

void test("v12 additional creators can advertise without a power-level event", async () => {
  const { client, writes } = discoveryClient();
  const sdk: MatrixSdkClientLike = client;
  sdk.roomState = async () => [
    { type: "m.room.create", sender: ALICE, content: { room_version: "12", additional_creators: [BRIDGE_USER_ID] } },
  ];
  const adapter = createMatrixClientAdapter({ ...CONFIG, responseMode: "thread" }, "token", { client });
  await adapter.start();
  assert.deepEqual(writes, [[ROOM_ID, discoveryType, threadAd, BRIDGE_USER_ID]]);
  await adapter.stop();
});

void test("stopping intake cancels a discovery retry waiting on state and its queued successor", async () => {
  const { client, settings, writes } = discoveryClient();
  const adapter = createMatrixClientAdapter(CONFIG, "token", { client });
  await adapter.start();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const sdk: MatrixSdkClientLike = client;
  const readState = client.roomState.bind(client);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  sdk.roomState = async (roomId) => {
    reads++;
    await gate;
    return readState(roomId);
  };
  settings.power = 50;
  for (let index = 0; index < 2; index++)
    client.emit(SDK_ROOM_STATE, event({ type: "m.room.power_levels", stateKey: "" }));
  assert.equal(reads, 1);
  adapter.stopIntake();
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.deepEqual(writes, []);
  await adapter.stop();
});

void test("validated state wins over a stale advertisement in the SDK timeline", async () => {
  const { client, settings, writes } = discoveryClient();
  settings.power = 50;
  const cached = event({ sender: BRIDGE_USER_ID, content: threadAd });
  client.getRooms = () => [{ ...room(), currentState: { getStateEvents: () => cached } }];
  const adapter = createMatrixClientAdapter({ ...CONFIG, responseMode: "thread" }, "token", { client });
  await adapter.start();
  assert.deepEqual(writes, [[ROOM_ID, discoveryType, threadAd, BRIDGE_USER_ID]]);
  await adapter.stop();
});

void test("removed rooms withdraw only existing self-authored state", async () => {
  const { client, settings, ads, writes } = discoveryClient();
  settings.power = 50;
  ads.set(ROOM_ID, event({ sender: BRIDGE_USER_ID, content: threadAd }));
  client.rooms.set(OTHER_ROOM_ID, room(OTHER_ROOM_ID));
  ads.set(OTHER_ROOM_ID, event({ sender: BRIDGE_USER_ID, content: threadAd }));
  client.rooms.set("!unrelated:example.org", room("!unrelated:example.org"));
  client.rooms.set("!foreign:example.org", room("!foreign:example.org"));
  ads.set("!foreign:example.org", event({ sender: ALICE, content: threadAd }));
  client.rooms.set("!empty:example.org", room("!empty:example.org"));
  ads.set("!empty:example.org", event({ sender: BRIDGE_USER_ID, content: {} }));
  const adapter = createMatrixClientAdapter({ ...CONFIG, responseMode: "thread" }, "token", { client });
  await adapter.start();
  assert.deepEqual(writes, [[OTHER_ROOM_ID, discoveryType, {}, BRIDGE_USER_ID]]);
  await adapter.stop();
});

void test("power checks and denied writes keep chat available and retry on a permission change", async () => {
  const { client, settings, writes } = discoveryClient();
  settings.levels = { state_default: 60 };
  const records: Array<{ event: string; fields: DiagnosticFields }> = [];
  const adapter = createMatrixClientAdapter(CONFIG, "token", { client, diagnostics: captureDiagnostics(records) });
  await adapter.start();
  assert.equal(writes.length, 0);
  assert.ok(records.some(({ fields }) => fields.roomId === ROOM_ID && fields.required === 60));
  const update = async () => {
    client.emit(SDK_ROOM_STATE, event({ type: "m.room.power_levels", stateKey: "" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  settings.levels = { state_default: 60, events: { [discoveryType]: 0 } };
  settings.forbidden = true;
  await update();
  assert.equal(writes.length, 1);
  assert.equal(records.filter((r) => r.event === "bridge-discovery-denied").length, 2);
  assert.doesNotMatch(JSON.stringify(records), /private/u);
  await adapter.sendHtmlMessage({
    roomId: ROOM_ID,
    transactionId: "ordinary",
    body: "reply",
    formattedBody: "reply" as MatrixSafeHtml,
  });
  assert.equal(client.sent.length, 1);
  assert.equal(adapter.lifecycle, "ready");
  settings.forbidden = false;
  await update();
  await update();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], [ROOM_ID, discoveryType, { version: 1, response_mode: "room" }, BRIDGE_USER_ID]);
  await adapter.stop();
});

function adapterFor(client: FakeSdkClient): MatrixClientAdapterImpl {
  return createMatrixClientAdapter(CONFIG, "access-token", { client });
}

function requiredAdapterFor(client: FakeSdkClient): MatrixClientAdapterImpl {
  return createMatrixClientAdapter(REQUIRED_CONFIG, "access-token", { client });
}

const CRYPTO_STATE: CryptoStatePaths = {
  databasePath: "/private/state/matrix-crypto",
  manifestPath: "/private/state/crypto-state.json",
};

function captureDiagnostics(
  records: Array<{ readonly event: string; readonly fields: DiagnosticFields }>,
): DiagnosticSink {
  return {
    emit(_level, eventName, fields = {}) {
      records.push({ event: eventName, fields });
    },
    debug() {
      /* no-op */
    },
    info() {
      /* no-op */
    },
    warn() {
      /* no-op */
    },
    error() {
      /* no-op */
    },
  };
}

interface RealSdkHttpHarnessOptions {
  readonly history?: (url: URL) => unknown;
  readonly syncFailures?: number;
  readonly syncFailureStatus?: number;
  readonly syncFailureErrcode?: string;
  readonly encryptedInitial?: boolean;
  readonly initialEventId?: string;
  readonly incrementalEventId?: string;
  readonly beforeIncremental?: () => Promise<void>;
}

interface RealSdkHttpHarness {
  readonly fetch: typeof globalThis.fetch;
  readonly syncRequests: URL[];
  readonly syncResponses: number;
}

function createRealSdkHttpHarness(options: RealSdkHttpHarnessOptions = {}): RealSdkHttpHarness {
  const syncRequests: URL[] = [];
  let syncResponses = 0;

  const fetch: typeof globalThis.fetch = async (input) => {
    let inputUrl: string;
    if (typeof input === "string") {
      inputUrl = input;
    } else if (input instanceof URL) {
      inputUrl = input.href;
    } else {
      inputUrl = input.url;
    }
    const url = new URL(inputUrl);
    let status = 200;
    let body: unknown = {};
    if (url.pathname.endsWith("/whoami")) {
      body = { user_id: BRIDGE_USER_ID, device_id: "BRIDGE-DEVICE" };
    } else if (url.pathname.endsWith("/versions")) {
      body = { versions: options.history ? ["v1.10"] : ["r0.6.0"] };
    } else if (options.history && /\/(?:relations|event)\//u.test(url.pathname)) {
      body = options.history(url);
    } else if (url.pathname.endsWith("/capabilities")) {
      body = { capabilities: {} };
    } else if (url.pathname.endsWith("/pushrules/")) {
      body = {
        global: {
          override: [],
          content: [],
          room: [],
          sender: [],
          underride: [],
        },
        device: {},
        account: {},
      };
    } else if (url.pathname.endsWith("/filter")) {
      body = { filter_id: "test-filter" };
    } else if (url.pathname.endsWith("/joined_rooms")) {
      body = { joined_rooms: [ROOM_ID] };
    } else if (url.pathname.endsWith("/state")) {
      body = [
        {
          type: "m.room.member",
          state_key: BRIDGE_USER_ID,
          content: { membership: "join" },
        },
      ];
    } else if (url.pathname.endsWith("/sync")) {
      syncRequests.push(url);
      const requestNumber = syncRequests.length;
      const failures = options.syncFailures ?? 0;
      if (requestNumber <= failures) {
        status = options.syncFailureStatus ?? 503;
        body = {
          errcode: options.syncFailureErrcode ?? "M_UNKNOWN",
          error: "temporary Matrix sync failure",
        };
      } else {
        if (syncResponses === 1) await options.beforeIncremental?.();
        syncResponses += 1;
        body = {
          next_batch: `next-${syncResponses}`,
          rooms: {
            join: {
              [ROOM_ID]: {
                state: {
                  events: [
                    {
                      event_id: `$member-${syncResponses}:example.org`,
                      room_id: ROOM_ID,
                      sender: BRIDGE_USER_ID,
                      type: "m.room.member",
                      state_key: BRIDGE_USER_ID,
                      content: { membership: "join" },
                    },
                  ],
                },
                timeline: {
                  events:
                    syncResponses === 1 || (syncResponses === 2 && options.incrementalEventId !== undefined)
                      ? [
                          {
                            event_id:
                              syncResponses === 1
                                ? (options.initialEventId ?? "$offline:example.org")
                                : options.incrementalEventId,
                            origin_server_ts: 1000,
                            room_id: ROOM_ID,
                            sender: ALICE,
                            type: options.encryptedInitial ? "m.room.encrypted" : "m.room.message",
                            content: options.encryptedInitial
                              ? {
                                  algorithm: "m.megolm.v1.aes-sha2",
                                  ciphertext: "not-forwarded",
                                }
                              : { msgtype: "m.text", body: "offline prompt" },
                          },
                        ]
                      : [],
                  limited: false,
                },
              },
            },
          },
          account_data: { events: [] },
          presence: { events: [] },
          to_device: { events: [] },
        };
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    fetch,
    syncRequests,
    get syncResponses() {
      return syncResponses;
    },
  };
}

let realSdkFetchLock: Promise<void> = Promise.resolve();

async function withFetch<T>(fetch: typeof globalThis.fetch, action: () => Promise<T>): Promise<T> {
  const previous = realSdkFetchLock;
  let release!: () => void;
  realSdkFetchLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  const previousFetch = globalThis.fetch;
  const previousSetTimeout = globalThis.setTimeout;
  globalThis.fetch = fetch;
  globalThis.setTimeout = ((...args: Parameters<typeof globalThis.setTimeout>) => {
    const timer = previousSetTimeout(...args);
    const delay = args[1];
    if (
      typeof delay === "number" &&
      delay >= 10_000 &&
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    return timer;
  }) as typeof globalThis.setTimeout;
  try {
    return await action();
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.setTimeout = previousSetTimeout;
    release();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

void test("constructs a token-authenticated client with the configured device", () => {
  let received: MatrixClientCreateOptions | undefined;
  const fake = readyClient();
  createMatrixClientAdapter(CONFIG, "secret-token", {
    clientFactory: (options) => {
      received = options;
      return fake;
    },
  });

  assert.deepEqual(received, {
    baseUrl: CONFIG.homeserver,
    accessToken: "secret-token",
    userId: CONFIG.userId,
    deviceId: CONFIG.deviceId,
    initialSyncLimit: 100,
  });
  assert.equal(fake.startCalls, 0);
});

void test("uses the Matrix SDK public client and ordinary MemoryStore", async () => {
  const store = new MatrixSdkMemoryStore();
  assert.equal(await store.getSavedSync(), null);
  assert.equal(store.getSyncToken(), null);
  assert.equal(typeof createMatrixSdkClient, "function");
  assert.equal(store.constructor, MatrixSdkMemoryStore);
});

void test("loads the pinned Matrix SDK through the default factory under strict ESM", async () => {
  const previousFetch = globalThis.fetch;
  let requestCount = 0;
  let sdkLogCalls = 0;
  const consoleMethods = ["debug", "error", "info", "log", "trace", "warn"] as const;
  const previousConsoleMethods = new Map<(typeof consoleMethods)[number], Console[(typeof consoleMethods)[number]]>();
  for (const method of consoleMethods) {
    previousConsoleMethods.set(method, console[method].bind(console));
    console[method] = (() => {
      sdkLogCalls += 1;
    }) as Console[(typeof consoleMethods)[number]];
  }
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response(JSON.stringify({ user_id: BRIDGE_USER_ID, device_id: "BRIDGE-DEVICE" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token");
    assert.deepEqual(await adapter.whoAmI(), {
      userId: BRIDGE_USER_ID,
      deviceId: "BRIDGE-DEVICE",
    });
    const { logger: matrixSdkRootLogger } = await import("matrix-js-sdk/lib/logger.js");
    matrixSdkRootLogger.debug("root logger must not enter ACP stdout");
    matrixSdkRootLogger
      .getChild("[MatrixRTCSession !room:example.org m.call#ROOM]")
      .debug("No membership changes detected for room !room:example.org");
    await adapter.stop();
  } finally {
    globalThis.fetch = previousFetch;
    for (const method of consoleMethods) {
      const previous = previousConsoleMethods.get(method);
      if (previous !== undefined) {
        console[method] = previous;
      }
    }
  }

  assert.equal(requestCount, 1);
  assert.equal(sdkLogCalls, 0);
});

void test("default SDK factory aborts a stalled send at 30 seconds and permits a same-transaction retry", async () => {
  const harness = createRealSdkHttpHarness();
  const attempts: string[] = [];
  let timeoutDelay: number | undefined;
  let expire: (() => void) | undefined;
  let aborted = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.pathname.includes("/send/")) return harness.fetch(input, init);
    attempts.push(url.pathname);
    if (attempts.length > 1) return jsonResponse({ event_id: "$sent:example.org" });
    return new Promise<Response>((_resolve, reject) => {
      assert.ok(init?.signal);
      init.signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(init.signal?.reason as Error);
        },
        { once: true },
      );
    });
  };
  await withFetch(fetch, async () => {
    const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token");
    await adapter.start();
    const previousSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: () => void, delay?: number) => {
      if (delay === 30_000) {
        timeoutDelay = delay;
        expire = callback;
      }
      return previousSetTimeout(callback, delay);
    }) as typeof globalThis.setTimeout;
    try {
      const part = renderMatrixResponse({
        roomId: ROOM_ID,
        inboundEventId: "$timeout:example.org",
        outcome: { kind: "agent", text: "reply" },
        maxOutputBytes: 4096,
        maxMatrixMessageBytes: 4096,
      })[0]!;
      const first = adapter.sendMessage(part);
      const rejected = assert.rejects(first, (error: unknown) => {
        assert.ok(error instanceof MatrixAdapterError);
        assert.equal(error.failure.retryable, true);
        return true;
      });
      for (let index = 0; attempts.length === 0 && index < 100; index += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(attempts.length, 1);
      assert.equal(timeoutDelay, 30_000);
      assert.ok(expire, "SDK send must install its HTTP timeout");
      expire();
      await rejected;
      assert.equal(aborted, true);
      await adapter.sendMessage(part);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0], attempts[1]);
    } finally {
      globalThis.setTimeout = previousSetTimeout;
      await adapter.stop();
    }
  });
});

void test("real SDK reads one recursive page and verifies a missing edit target without replaying events", async () => {
  const requests: URL[] = [];
  const snapshot = { version: 1, title: "Title", summary: "Answer: latest", status: "idle", revision: 9 } as const;
  const message = { threadRootEventId: "$root", body: "Answer", formattedBody: "Answer", snapshot };
  const original = {
    event_id: "$original",
    sender: BRIDGE_USER_ID,
    room_id: ROOM_ID,
    type: "m.room.message",
    content: matrixHtmlContent({ ...message, snapshot: { ...snapshot, revision: 5 } }),
  };
  const harness = createRealSdkHttpHarness({
    history: (url) => {
      requests.push(url);
      if (url.pathname.includes("/event/")) return original;
      return {
        chunk: [
          { ...original, event_id: "$user", sender: ALICE },
          { ...original, event_id: "$edit", content: matrixHtmlContent(message, "$original") },
        ],
        next_batch: "ignored",
      };
    },
  });
  await withFetch(harness.fetch, async () => {
    const adapter = createMatrixClientAdapter({ ...CONFIG, responseMode: "thread" }, "runtime-test-token");
    const batches: MatrixSyncBatch[] = [];
    adapter.onSyncBatch((batch) => {
      batches.push(batch);
    });
    try {
      await adapter.start();
      await assert.rejects(adapter.recoverThreadMetadata(OTHER_ROOM_ID, "$root"));
      assert.deepEqual(await adapter.recoverThreadMetadata(ROOM_ID, "$root"), snapshot);
      assert.deepEqual(
        requests.map((url) => decodeURIComponent(url.pathname)),
        [`/_matrix/client/v1/rooms/${ROOM_ID}/relations/$root`, `/_matrix/client/v3/rooms/${ROOM_ID}/event/$original`],
      );
      assert.deepEqual(Object.fromEntries(requests[0]!.searchParams), { dir: "b", recurse: "true", limit: "10" });
      const events = batches.flatMap((batch) => batch.rooms.flatMap((room) => room.timeline));
      assert.deepEqual(
        events.filter((item) => item.type === "m.room.message").map((item) => item.eventId),
        ["$offline:example.org"],
      );
    } finally {
      await adapter.stop();
    }
  });
});

void test("real SDK initial startup omits since, applies the initial limit, and preserves history", async () => {
  const harness = createRealSdkHttpHarness();
  const batches: MatrixSyncBatch[] = [];
  await withFetch(harness.fetch, async () => {
    const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token");
    adapter.onSyncBatch((batch) => {
      batches.push(batch);
    });
    await adapter.whoAmI();
    await adapter.start();
    assert.equal(harness.syncResponses >= 1, true);
    assert.equal(harness.syncRequests[0]?.searchParams.has("since"), false);
    assert.equal(harness.syncRequests[0]?.searchParams.has("_cacheBuster"), true);
    const filter = JSON.parse(harness.syncRequests[0]?.searchParams.get("filter") ?? "{}") as {
      room?: { timeline?: { limit?: number } };
    };
    assert.equal(filter.room?.timeline?.limit, 100);
    assert.equal(
      batches
        .flatMap((batch) => batch.rooms.flatMap((room) => room.timeline))
        .some((event) => event.content.body === "offline prompt"),
      true,
    );
    assert.equal(batches[0]?.phase, "initial");
    assert.equal(batches[0]?.rooms[0]?.timeline[0]?.isLive, false);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    await adapter.stop();
  });
});

void test("real SDK startup uses the SDK next_batch boundary for later requests", async () => {
  const harness = createRealSdkHttpHarness();
  const batches: MatrixSyncBatch[] = [];
  await withFetch(harness.fetch, async () => {
    const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token");
    adapter.onSyncBatch((batch) => {
      batches.push(batch);
    });
    await adapter.whoAmI();
    await adapter.start();
    const firstSync = harness.syncRequests[0];
    const secondSync = harness.syncRequests[1];
    assert.equal(firstSync?.searchParams.has("since"), false);
    assert.equal(secondSync?.searchParams.get("since"), "next-1");
    assert.equal(batches[0]?.phase, "initial");
    assert.equal(
      batches
        .flatMap((batch) => batch.rooms.flatMap((room) => room.timeline))
        .filter((event) => event.content.body === "offline prompt").length,
      1,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    await adapter.stop();
  });
});

void test("real SDK startup and room to thread restart apply the persisted history policy", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "matrix-sdk-startup-"));
  const identity = { homeserver: CONFIG.homeserver, userId: CONFIG.userId, deviceId: CONFIG.deviceId };
  const received: InboundMatrixEvent[] = [];
  const phases: string[] = [];
  try {
    // Exercise the actual PREPARED/SYNCING callbacks, adapter, coordinator and
    // disk ledger together. A missed input becomes history on the next run.
    for (const [mode, initialized, historyId, directory] of [
      ["room", false, "$baseline:example.org", stateDir],
      ["thread", true, "$offline:example.org", stateDir],
      ["thread", true, "$offline:example.org", stateDir],
      ["thread", false, "$offline:example.org", join(stateDir, "fresh-thread")],
    ] as const) {
      const before = received.length;
      const stateStore = await openBridgeStateStore({ stateDir: directory, identity });
      assert.equal(stateStore.getSnapshot().initialized, initialized);
      const config: BridgeConfig = {
        ...CONFIG_WITH_INITIAL_LIMIT,
        stateDir: directory,
        matrix: { ...CONFIG, responseMode: mode, defaultMessageDelivery: "steer" },
      };
      const coordinator = new MatrixSyncCoordinator({
        config,
        stateStore,
        clock: { ...systemClock, now: () => 1000 },
        onFatal: () => assert.fail("unexpected startup state failure"),
        bridge: {
          openIntake() {},
          enableDispatch() {},
          async handleTimelineEvent(event, terminal) {
            received.push(event);
            await terminal?.();
          },
        },
      });
      const harness = createRealSdkHttpHarness({ initialEventId: historyId });
      await withFetch(harness.fetch, async () => {
        const adapter = createMatrixClientAdapter(config, "runtime-test-token");
        adapter.onSyncBatch(async (batch) => {
          phases.push(batch.phase);
          await coordinator.handleBatch(batch);
        });
        try {
          await adapter.whoAmI();
          await adapter.start();
          await coordinator.flush();
          assert.equal(phases[0], "initial");
        } finally {
          await adapter.stop();
          await coordinator.flush();
        }
      });
      assert.equal(received.length, initialized ? 1 : before);
      assert.equal(stateStore.isEventCompleted(ROOM_ID, historyId), true);
      phases.length = 0;
    }
    assert.equal(received[0]?.isLive, true);
    assert.equal(received[0]?.isCatchUp, true);
    assert.equal(received[0]?.timeline?.phase, "incremental");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

void test("real SDK incremental input during an awaited startup baseline is admitted after history suppression", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "matrix-sdk-startup-race-"));
  const identity = { homeserver: CONFIG.homeserver, userId: CONFIG.userId, deviceId: CONFIG.deviceId };
  const store = await openBridgeStateStore({ stateDir, identity });
  const received: InboundMatrixEvent[] = [];
  const phases: string[] = [];
  const config = { ...CONFIG_WITH_INITIAL_LIMIT, stateDir };
  const coordinator = new MatrixSyncCoordinator({
    config,
    stateStore: store,
    clock: systemClock,
    onFatal: () => assert.fail("unexpected startup failure"),
    bridge: {
      openIntake() {},
      enableDispatch() {},
      async handleTimelineEvent(event, terminal) {
        received.push(event);
        await terminal?.();
      },
    },
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const initialEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const harness = createRealSdkHttpHarness({
    incrementalEventId: "$during-baseline:example.org",
    beforeIncremental: () => initialEntered,
  });
  try {
    await withFetch(harness.fetch, async () => {
      const adapter = createMatrixClientAdapter(config, "runtime-test-token");
      adapter.onSyncBatch(async (batch) => {
        phases.push(batch.phase);
        if (batch.phase === "initial") {
          entered();
          await gate;
        }
        await coordinator.handleBatch(batch);
      });
      await adapter.whoAmI();
      const starting = adapter.start();
      void starting.catch(() => {});
      try {
        await initialEntered;
        // A third request proves the second SDK response and its callbacks
        // crossed PREPARED while initial baseline persistence was still gated.
        const deadline = Date.now() + 5000;
        while (harness.syncRequests.length < 3 && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(harness.syncRequests.length >= 3, true);
        assert.equal(store.getSnapshot().initialized, false);
        assert.equal(received.length, 0);
        release();
        await starting;
        while (!store.isEventCompleted(ROOM_ID, "$during-baseline:example.org") && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        assert.deepEqual(
          received.map(({ eventId }) => eventId),
          ["$during-baseline:example.org"],
        );
        assert.equal(received[0]?.isLive, true);
        assert.equal(received[0]?.isCatchUp, false);
        assert.equal(store.isEventCompleted(ROOM_ID, "$offline:example.org"), true);
        assert.equal(store.isEventCompleted(ROOM_ID, "$during-baseline:example.org"), true);
        assert.equal(phases[0], "initial");
        assert.equal(phases[1], "incremental");
      } finally {
        release();
        await adapter.stop();
        await starting.catch(() => {});
        await coordinator.flush();
      }
    });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

void test("real SDK encrypted initial events remain outside disabled-mode intake", async () => {
  const harness = createRealSdkHttpHarness({ encryptedInitial: true });
  const batches: MatrixSyncBatch[] = [];
  await withFetch(harness.fetch, async () => {
    const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token");
    adapter.onSyncBatch((batch) => {
      batches.push(batch);
    });
    await adapter.whoAmI();
    await adapter.start();
    assert.equal(batches[0]?.phase, "initial");
    assert.equal(
      batches
        .flatMap((batch) => batch.rooms.flatMap((room) => room.timeline))
        .some((event) => event.eventId === "$offline:example.org"),
      false,
    );
    await adapter.stop();
  });
});

void test("real SDK retries failed initial sync requests without switching to incremental mode", async () => {
  const harness = createRealSdkHttpHarness({ syncFailures: 2 });
  await withFetch(harness.fetch, async () => {
    const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token");
    await adapter.whoAmI();
    await adapter.start();
    assert.deepEqual(
      harness.syncRequests.slice(0, 3).map((request) => request.searchParams.get("since")),
      [null, null, null],
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    await adapter.stop();
  });
});

void test("real SDK keeps runtime retry ownership through three failed syncs after normal startup", async () => {
  const syncRequests: URL[] = [];
  let successfulSyncs = 0;
  let runtimeFailures = 0;
  let runtimeMode = false;
  let releaseNextSync: (() => void) | undefined;

  const fetch: typeof globalThis.fetch = async (input) => {
    const inputUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(inputUrl);
    if (url.pathname.endsWith("/whoami")) {
      return jsonResponse({
        user_id: BRIDGE_USER_ID,
        device_id: "BRIDGE-DEVICE",
      });
    }
    if (url.pathname.endsWith("/versions")) {
      return jsonResponse({ versions: ["r0.6.0"] });
    }
    if (url.pathname.endsWith("/capabilities")) {
      return jsonResponse({ capabilities: {} });
    }
    if (url.pathname.endsWith("/pushrules/")) {
      return jsonResponse({
        global: {
          override: [],
          content: [],
          room: [],
          sender: [],
          underride: [],
        },
        device: {},
        account: {},
      });
    }
    if (url.pathname.endsWith("/filter")) {
      return jsonResponse({ filter_id: "runtime-recovery-filter" });
    }
    if (url.pathname.endsWith("/joined_rooms")) {
      return jsonResponse({ joined_rooms: [ROOM_ID] });
    }
    if (url.pathname.endsWith("/state")) {
      return jsonResponse([
        {
          type: "m.room.member",
          state_key: BRIDGE_USER_ID,
          content: { membership: "join" },
        },
        {
          type: discoveryType,
          state_key: BRIDGE_USER_ID,
          sender: BRIDGE_USER_ID,
          content: { version: 1, response_mode: CONFIG.responseMode },
        },
      ]);
    }
    if (url.pathname.endsWith("/sync")) {
      syncRequests.push(url);
      if (successfulSyncs > 0) {
        await new Promise<void>((resolve) => {
          releaseNextSync = resolve;
        });
      }
      if (runtimeMode && runtimeFailures < 3) {
        runtimeFailures += 1;
        return jsonResponse({ errcode: "M_UNKNOWN", error: "temporary failure" }, 503);
      }
      successfulSyncs += 1;
      return jsonResponse({
        next_batch: `runtime-next-${successfulSyncs}`,
        rooms: {
          join: {
            [ROOM_ID]: {
              state: {
                events: [
                  {
                    event_id: "$member:example.org",
                    room_id: ROOM_ID,
                    sender: BRIDGE_USER_ID,
                    type: "m.room.member",
                    state_key: BRIDGE_USER_ID,
                    content: { membership: "join" },
                  },
                ],
              },
              timeline: { events: [], limited: false },
            },
          },
        },
        account_data: { events: [] },
        presence: { events: [] },
        to_device: { events: [] },
      });
    }
    return jsonResponse({});
  };

  const previousRandom = Math.random;
  Math.random = () => 0;
  try {
    await withFetch(fetch, async () => {
      const records: Array<{
        readonly event: string;
        readonly fields: DiagnosticFields;
      }> = [];
      const adapter = createMatrixClientAdapter(CONFIG, "runtime-test-token", {
        diagnostics: captureDiagnostics(records),
      });
      const fatal: FatalErrorRecord[] = [];
      adapter.onFatalError((error) => fatal.push(error));
      try {
        await adapter.whoAmI();
        await adapter.start();
        runtimeMode = true;

        for (let attempt = 0; attempt < 4; attempt += 1) {
          while (releaseNextSync === undefined) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          const release = releaseNextSync;
          releaseNextSync = undefined;
          release();
        }
        for (
          let turn = 0;
          turn < 100 && !records.some((record) => record.event === "matrix-connection-restored");
          turn += 1
        ) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.equal(runtimeFailures, 3);
        assert.equal(fatal.length, 0);
        assert.deepEqual(
          syncRequests.slice(0, 5).map((request) => request.searchParams.get("since")),
          [null, "runtime-next-1", "runtime-next-1", "runtime-next-1", "runtime-next-1"],
        );
        assert.deepEqual(
          records.map((record) => record.event),
          ["matrix-connection-lost", "matrix-reconnect-retry", "matrix-connection-restored"],
        );
      } finally {
        await adapter.stop();
      }
    });
  } finally {
    Math.random = previousRandom;
  }
});

void test("returns strict whoami identity data and validates configured IDs", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const identity = await adapter.whoAmI();
  assert.deepEqual(identity, {
    userId: BRIDGE_USER_ID,
    deviceId: "BRIDGE-DEVICE",
  });
  assert.deepEqual(await adapter.validateIdentity(), identity);
  assert.deepEqual(await adapter.validateConfiguredRooms(), {
    rooms: [{ roomId: ROOM_ID, membership: "join", encrypted: false }],
  });

  fake.whoamiResponse = { user_id: BRIDGE_USER_ID };
  await assert.rejects(
    () => adapter.whoAmI(),
    (error: unknown) => error instanceof MatrixAdapterError && /missing a user or device/u.test(error.message),
  );

  assert.throws(
    () => assertMatrixIdentity({ userId: "@wrong:example.org", deviceId: "BRIDGE-DEVICE" }, CONFIG),
    /does not match the configured user ID/u,
  );
  assert.throws(
    () => assertMatrixIdentity({ userId: BRIDGE_USER_ID, deviceId: "WRONG" }, CONFIG),
    /does not match the configured device ID/u,
  );
});

void test("required mode initializes Rust crypto before sync, validates encrypted rooms, and exposes normalized public keys", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  fake.startClientAction = () => {
    assert.equal(fake.cryptoInitialized, true);
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "initial-cursor" });
  };
  fake.ownDeviceKeys = {
    ed25519: "  ed25519-public  ",
    curve25519: "curve25519-public",
  };
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  assert.deepEqual(fake.cryptoInitOptions, {
    useIndexedDB: true,
    cryptoDatabasePrefix: CRYPTO_STATE.databasePath,
  });
  assert.deepEqual(await adapter.getDeviceKeyFingerprints(), {
    ed25519Fingerprint: "ed25519-public",
    curve25519Fingerprint: "curve25519-public",
  });
  await adapter.start();
  await adapter.stop();
  assert.equal(fake.stopCalls, 1);
});

void test("Rust verification adapter uses phase/capability events without reading the unsupported methods getter", async () => {
  const fake = readyClient();
  const raw = new RustVerificationRequestDouble();
  fake.cryptoInitialized = true;
  fake.verificationRequest = raw;
  const adapter = createMatrixCryptoAdapter(fake);
  const request = await adapter.requestDeviceVerification("@trusted:example.org", "TRUSTED01");

  assert.equal(request.phase, "requested");
  assert.equal(request.supportsMethod("m.sas.v1"), false);
  assert.equal(raw.methodsRead, false);

  await request.accept();
  assert.equal(raw.acceptCalls, 1);
  assert.equal(request.phase, "ready");

  let changes = 0;
  const unsubscribe = request.onChange(() => {
    changes += 1;
  });
  raw.phase = 3;
  raw.emit("change");
  unsubscribe();
  assert.equal(request.phase, "ready");
  assert.equal(request.supportsMethod("m.sas.v1"), true);
  assert.equal(changes, 1);
  assert.equal(raw.methodsRead, false);
});

void test("required mode rejects a configured plaintext room at startup", async () => {
  const fake = readyClient();
  fake.encryptionEnabledInRoom = false;
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);

  await assert.rejects(() => adapter.start(), /is not encrypted/u);
  assert.equal(fake.stopCalls, 1);
});

void test("required mode admits late decryption once and rejects plaintext", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  const received: InboundMatrixEvent[] = [];
  adapter.onSyncBatch((batch) => {
    for (const room of batch.rooms) {
      received.push(...room.timeline);
    }
  });
  await adapter.start();

  let clearContent: unknown = null;
  const encrypted = {
    ...event({
      eventId: "$late-decryption:example.org",
      encrypted: true,
      content: {
        algorithm: "m.megolm.v1.aes-sha2",
        ciphertext: "never-exposed",
      },
    }),
    getClearContent: () => clearContent,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  fake.emit(SDK_EVENT, encrypted);
  assert.equal(received.length, 0);
  clearContent = { msgtype: "m.text", body: "decrypted" };
  fake.emit(SDK_EVENT, encrypted);
  fake.emit(SDK_EVENT, encrypted);
  fake.emit(SDK_SYNC, "SYNCING", "PREPARED", {
    nextSyncToken: "late-decryption-cursor",
  });
  assert.equal(received.length, 1);
  const delivered = received.at(0);
  assert.ok(delivered);
  assert.deepEqual(delivered.content, { msgtype: "m.text", body: "decrypted" });
  assert.equal(delivered.isEncrypted, true);
  assert.equal(delivered.isDecrypted, true);

  fake.emit(
    SDK_EVENT,
    event({
      eventId: "$plaintext-in-required:example.org",
      content: { msgtype: "m.text", body: "must-reject" },
    }),
  );
  assert.equal(received.length, 1);
  await adapter.stop();
});

void test("closes global-only encrypted initial sync at the batch cutoff", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  let clearContent: unknown = null;
  const encrypted = {
    ...event({
      eventId: "$global-only-catch-up:example.org",
      encrypted: true,
      content: {
        algorithm: "m.megolm.v1.aes-sha2",
        ciphertext: "not-forwarded",
      },
    }),
    getClearContent: () => clearContent,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  fake.startClientAction = () => {
    // Deliberately omit Room.timeline: some SDK versions surface the first
    // ciphertext only through the global event callback.
    fake.emit(SDK_EVENT, encrypted);
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "initial-cursor" });
  };
  const records: Array<{
    readonly event: string;
    readonly fields: DiagnosticFields;
  }> = [];
  const batches: MatrixSyncBatch[] = [];
  const adapter = createMatrixClientAdapter(REQUIRED_CONFIG, "access-token", {
    client: fake,
    diagnostics: captureDiagnostics(records),
  });
  await adapter.initializeCrypto(CRYPTO_STATE);
  adapter.onSyncBatch((batch) => {
    batches.push(batch);
  });
  await adapter.start();

  assert.deepEqual(batches[0]?.rooms, [
    {
      roomId: ROOM_ID,
      timeline: [],
      terminalEventIds: ["$global-only-catch-up:example.org"],
      limited: false,
    },
  ]);
  const omission = records.find((record) => record.event === "matrix-encrypted-initial-event-omitted");
  assert.deepEqual(omission?.fields, {
    reason: "decryption_pending_at_initial_sync_cutoff",
    phase: "initial",
    count: 1,
  });
  assert.doesNotMatch(JSON.stringify(omission), /global-only-catch-up|room:example|alice|not-forwarded/u);

  clearContent = { msgtype: "m.text", body: "late catch-up" };
  fake.emit("Event.decrypted", encrypted);
  assert.doesNotMatch(JSON.stringify(records), /not-forwarded|late catch-up/u);
  await adapter.stop();
});

void test("keeps initial decrypted events in Matrix timeline order after out-of-order completion", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  let firstClear: unknown = null;
  let secondClear: unknown = null;
  const first = {
    ...event({
      eventId: "$ordered-first:example.org",
      encrypted: true,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "first" },
    }),
    getClearContent: () => firstClear,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  const second = {
    ...event({
      eventId: "$ordered-second:example.org",
      encrypted: true,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "second" },
    }),
    getClearContent: () => secondClear,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  fake.startClientAction = () => {
    fake.emit(SDK_TIMELINE, first, undefined, false, false, {
      liveEvent: true,
    });
    fake.emit(SDK_TIMELINE, second, undefined, false, false, {
      liveEvent: true,
    });
    fake.emit(SDK_EVENT, first);
    fake.emit(SDK_EVENT, second);
    secondClear = { msgtype: "m.text", body: "second" };
    fake.emit("Event.decrypted", second);
    firstClear = { msgtype: "m.text", body: "first" };
    fake.emit("Event.decrypted", first);
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "ordered-cursor" });
  };
  const batches: MatrixSyncBatch[] = [];
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  adapter.onSyncBatch((batch) => {
    batches.push(batch);
  });
  await adapter.start();

  assert.deepEqual(
    batches[0]?.rooms[0]?.timeline.map((inbound) => inbound.eventId),
    ["$ordered-first:example.org", "$ordered-second:example.org"],
  );
  await adapter.stop();
});

void test("preserves already-decrypted first-sync encrypted history after PREPARED", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  const encrypted = {
    ...event({
      eventId: "$initial-clear:example.org",
      encrypted: true,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "history" },
      clearContent: { msgtype: "m.text", body: "history must stay hidden" },
    }),
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  fake.startClientAction = () => {
    fake.emit(SDK_EVENT, encrypted);
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "initial-cursor" });
  };
  const batches: MatrixSyncBatch[] = [];
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  adapter.onSyncBatch((batch) => {
    batches.push(batch);
  });
  await adapter.start();
  fake.emit("Event.decrypted", encrypted);

  assert.equal(batches[0]?.phase, "initial");
  assert.equal(batches[0]?.rooms[0]?.timeline[0]?.eventId, "$initial-clear:example.org");
  assert.equal(batches[0]?.rooms[0]?.timeline[0]?.isLive, false);
  await adapter.stop();
});

void test("suppresses unresolved first-sync ciphertext after the initial cutoff", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  let clearContent: unknown = null;
  const encrypted = {
    ...event({
      eventId: "$initial-ciphertext:example.org",
      encrypted: true,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "history" },
    }),
    getClearContent: () => clearContent,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  fake.startClientAction = () => {
    fake.emit(SDK_EVENT, encrypted);
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "initial-cursor" });
  };
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  const batches: MatrixSyncBatch[] = [];
  adapter.onSyncBatch((batch) => {
    batches.push(batch);
  });
  await adapter.start();

  clearContent = { msgtype: "m.text", body: "history must stay hidden" };
  fake.emit("Event.decrypted", encrypted);
  assert.deepEqual(batches[0]?.rooms, [
    {
      roomId: ROOM_ID,
      timeline: [],
      terminalEventIds: ["$initial-ciphertext:example.org"],
      limited: false,
    },
  ]);
  await adapter.stop();
});

void test("bounds encrypted pending state and removes SDK retry listeners on stop", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  let oldestClear: unknown = null;
  const oldest = {
    ...event({
      eventId: "$pending-0:example.org",
      encrypted: true,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "oldest" },
    }),
    getClearContent: () => oldestClear,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  const adapter = requiredAdapterFor(fake);
  const received: InboundMatrixEvent[] = [];
  adapter.onSyncBatch((batch) => {
    for (const room of batch.rooms) {
      received.push(...room.timeline);
    }
  });
  await adapter.initializeCrypto(CRYPTO_STATE);
  await adapter.start();
  fake.emit(SDK_EVENT, oldest);
  for (let index = 1; index <= 10_000; index += 1) {
    fake.emit(
      SDK_EVENT,
      event({
        eventId: `$pending-${index}:example.org`,
        encrypted: true,
        content: {
          algorithm: "m.megolm.v1.aes-sha2",
          ciphertext: `ciphertext-${index}`,
        },
      }),
    );
  }
  oldestClear = {
    msgtype: "m.text",
    body: "oldest retried after bounded eviction",
  };
  fake.emit("Event.decrypted", oldest);
  fake.emit(SDK_SYNC, "SYNCING", "PREPARED", {
    nextSyncToken: "pending-cursor",
  });
  assert.deepEqual(
    received.map((inbound) => inbound.content.body),
    ["oldest retried after bounded eviction"],
  );

  await adapter.stop();
  fake.emit("Event.decrypted", oldest);
  assert.deepEqual(
    received.map((inbound) => inbound.content.body),
    ["oldest retried after bounded eviction"],
  );
  assert.equal(
    [...fake.listeners.values()].reduce((count, listeners) => count + listeners.size, 0),
    0,
  );
});

void test("suppresses SDK decryption-failure clear content and reports metadata only", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  const records: Array<{
    readonly event: string;
    readonly fields: DiagnosticFields;
  }> = [];
  const adapter = createMatrixClientAdapter(REQUIRED_CONFIG, "access-token", {
    client: fake,
    diagnostics: captureDiagnostics(records),
  });
  await adapter.initializeCrypto(CRYPTO_STATE);
  const received: InboundMatrixEvent[] = [];
  const failures: Array<{ readonly eventId: string; readonly reason: string }> = [];
  adapter.onSyncBatch((batch) => {
    for (const room of batch.rooms) {
      received.push(...room.timeline);
    }
  });
  adapter.onDecryptionFailure((failure, metadata) => {
    failures.push({ eventId: metadata.eventId, reason: failure.reason });
  });
  await adapter.start();

  const failed = {
    ...event({
      eventId: "$undecryptable:example.org",
      encrypted: true,
      content: {
        algorithm: "m.megolm.v1.aes-sha2",
        ciphertext: "secret-ciphertext",
      },
      clearContent: { msgtype: "m.bad.encrypted", body: "sdk error details" },
    }),
    isDecryptionFailure: () => true,
  } satisfies MatrixSdkEventLike;
  fake.emit(SDK_EVENT, failed);

  assert.deepEqual(received, []);
  assert.deepEqual(failures, [{ eventId: "$undecryptable:example.org", reason: "decryption_failed" }]);
  const diagnostic = records.find((record) => record.event === "matrix-decryption-failed");
  assert.deepEqual(diagnostic?.fields, {
    reason: "decryption_failed",
    phase: "decryption",
    count: 1,
  });
  assert.doesNotMatch(
    JSON.stringify(diagnostic),
    /undecryptable|room:example|alice|secret-ciphertext|sdk error details/u,
  );
  await adapter.stop();
});

void test("does not admit asynchronous first-sync history after the initial cutoff", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  let clearContent: unknown = null;
  const encrypted = {
    ...event({
      eventId: "$catch-up-late:example.org",
      encrypted: true,
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "ciphertext" },
    }),
    getClearContent: () => clearContent,
    getClearType: () => "m.room.message",
  } satisfies MatrixSdkEventLike;
  fake.startClientAction = () => {
    fake.emit(SDK_TIMELINE, encrypted, undefined, false, false, {
      liveEvent: true,
    });
    fake.emit(SDK_EVENT, encrypted);
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "initial-cursor" });
  };
  const batches: MatrixSyncBatch[] = [];
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  adapter.onSyncBatch((batch) => {
    batches.push(batch);
  });
  await adapter.start();

  assert.deepEqual(batches, [
    {
      phase: "initial",
      rooms: [
        {
          roomId: ROOM_ID,
          timeline: [],
          terminalEventIds: ["$catch-up-late:example.org"],
          limited: false,
        },
      ],
    },
  ]);
  clearContent = { msgtype: "m.text", body: "too late" };
  fake.emit(SDK_EVENT, encrypted);
  assert.deepEqual(batches, [
    {
      phase: "initial",
      rooms: [
        {
          roomId: ROOM_ID,
          timeline: [],
          terminalEventIds: ["$catch-up-late:example.org"],
          limited: false,
        },
      ],
    },
  ]);
  await adapter.stop();
});

void test("preserves initial sync events, buffers post-ready events, and preserves order", async () => {
  const fake = readyClient();
  const initial = event({ eventId: "$initial:example.org" });
  const firstLive = event({
    eventId: "$first:example.org",
    content: { msgtype: "m.text", body: "first" },
  });
  const secondLive = event({
    eventId: "$second:example.org",
    content: { msgtype: "m.text", body: "second" },
  });
  const history = event({ eventId: "$history:example.org" });
  fake.startClientAction = () => {
    fake.emit(SDK_TIMELINE, initial, undefined, false, false, {
      liveEvent: false,
    });
    fake.emit(SDK_SYNC, "PREPARED", null, { nextSyncToken: "initial-cursor" });
  };

  const received: InboundMatrixEvent[] = [];
  const adapter = adapterFor(fake);
  adapter.onSyncBatch((batch) => {
    for (const room of batch.rooms) {
      received.push(...room.timeline);
    }
  });
  await adapter.start();

  fake.emit(SDK_EVENT, firstLive);
  fake.emit(SDK_TIMELINE, firstLive, undefined, false, false, {
    liveEvent: true,
  });
  fake.emit(SDK_TIMELINE, secondLive, undefined, false, false, {
    liveEvent: true,
  });
  fake.emit(SDK_TIMELINE, history, undefined, false, false, {
    liveEvent: false,
  });
  fake.emit(SDK_SYNC, "SYNCING", "PREPARED", { nextSyncToken: "live-cursor" });

  assert.deepEqual(
    received.map((inbound) => inbound.eventId),
    ["$initial:example.org", "$first:example.org", "$second:example.org"],
  );
  assert.equal(received[0]?.isLive, false);
  assert.equal(received[1]?.isLive, true);
  assert.equal(received[1]?.isPlaintext, true);
  assert.deepEqual(received[1]?.content, { msgtype: "m.text", body: "first" });

  const outsideAllowlist = event({
    eventId: "$outside:example.org",
    roomId: OTHER_ROOM_ID,
    sender: "@untrusted:example.org",
  });
  fake.emit(SDK_EVENT, outsideAllowlist);
  fake.emit(SDK_SYNC, "SYNCING", "SYNCING", {
    nextSyncToken: "outside-cursor",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(received.at(-1)?.roomId, OTHER_ROOM_ID);
});

void test("passes the configured initial sync limit to the SDK", async () => {
  const fake = readyClient();
  const adapter = createMatrixClientAdapter(CONFIG_WITH_INITIAL_LIMIT, "access-token", { client: fake });
  await adapter.start();
  assert.deepEqual(fake.startClientOptions, { initialSyncLimit: 7 });
  await adapter.stop();
});

void test("fails startup when the initial sync response has no next token", async () => {
  const fake = new FakeSdkClient();
  fake.rooms.set(ROOM_ID, room());
  fake.startClientAction = () => {
    fake.emit(SDK_SYNC, "PREPARED", null, {});
  };
  const adapter = adapterFor(fake);
  await assert.rejects(() => adapter.start(), /Matrix sync response did not establish a next sync token/u);
  assert.equal(fake.stopCalls, 1);
});

void test("treats a malformed runtime sync boundary as fatal", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const fatal: FatalErrorRecord[] = [];
  adapter.onFatalError((error) => fatal.push(error));
  await adapter.start();

  fake.emit(SDK_SYNC, "SYNCING", "SYNCING", {});
  assert.deepEqual(fatal, [
    {
      code: "matrix_transport",
      message: "Matrix sync response did not establish a next sync token",
    },
  ]);
  await adapter.stop();
});

void test("requires every configured room to be joined and unencrypted", async () => {
  for (const [configuredRoom, expected] of [
    [null, /is not joined/u],
    [room(ROOM_ID, "leave"), /is not joined/u],
    [room(ROOM_ID, "join", true), /is encrypted/u],
  ] as const) {
    const fake = readyClient();
    fake.rooms.clear();
    if (configuredRoom !== null) {
      fake.rooms.set(ROOM_ID, configuredRoom);
    }
    const fatal: FatalErrorRecord[] = [];
    const adapter = adapterFor(fake);
    adapter.onFatalError((error) => fatal.push(error));
    await assert.rejects(() => adapter.start(), expected);
    assert.equal(fatal.length, 1);
    assert.equal(fatal[0]?.code, "matrix_invariant");
    assert.equal(fake.stopCalls, 1);
  }
});

void test("validates current joined rooms and room state independently of local room flags", async () => {
  const missing = readyClient();
  missing.joinedRoomsOverride = [];
  await assert.rejects(() => adapterFor(missing).start(), /is not joined/u);

  const encrypted = readyClient();
  encrypted.roomStateOverride = [{ type: "m.room.encryption" }];
  await assert.rejects(() => adapterFor(encrypted).start(), /is encrypted/u);
});

interface FatalErrorRecord {
  readonly code: string;
  readonly message: string;
}

void test("signals runtime room invariants but ignores other users' membership", async () => {
  const otherUserClient = readyClient();
  const otherFatal: FatalErrorRecord[] = [];
  const otherAdapter = adapterFor(otherUserClient);
  otherAdapter.onFatalError((error) => otherFatal.push(error));
  await otherAdapter.start();
  otherUserClient.emit(SDK_MEMBER_MEMBERSHIP, event({ type: "m.room.member" }), {
    roomId: ROOM_ID,
    userId: ALICE,
    membership: "leave",
  });
  assert.deepEqual(otherFatal, []);

  const encryptedClient = readyClient();
  const encryptedFatal: FatalErrorRecord[] = [];
  const encryptedAdapter = adapterFor(encryptedClient);
  encryptedAdapter.onFatalError((error) => encryptedFatal.push(error));
  await encryptedAdapter.start();
  encryptedClient.emit(
    SDK_ROOM_STATE,
    event({ type: "m.room.encryption", eventId: "$encryption:example.org" }),
    {},
    null,
  );
  assert.equal(encryptedFatal[0]?.code, "matrix_invariant");
  assert.match(encryptedFatal[0]?.message ?? "", /became encrypted/u);

  const leftClient = readyClient();
  const leftFatal: FatalErrorRecord[] = [];
  const leftAdapter = adapterFor(leftClient);
  leftAdapter.onFatalError((error) => leftFatal.push(error));
  await leftAdapter.start();
  leftClient.emit(SDK_MY_MEMBERSHIP, leftClient.rooms.get(ROOM_ID), "leave", "join");
  leftClient.emit(
    SDK_MEMBER_MEMBERSHIP,
    event({
      type: "m.room.member",
      stateKey: BRIDGE_USER_ID,
      content: { membership: "leave" },
    }),
    { roomId: ROOM_ID, userId: BRIDGE_USER_ID, membership: "leave" },
  );
  assert.equal(leftFatal.length, 1);
  assert.match(leftFatal[0]?.message ?? "", /left configured Matrix room/u);
});

void test("required mode treats a runtime crypto room-state mismatch as fatal", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  const fatal: FatalErrorRecord[] = [];
  const adapter = requiredAdapterFor(fake);
  adapter.onFatalError((error) => fatal.push(error));
  await adapter.initializeCrypto(CRYPTO_STATE);
  await adapter.start();

  fake.encryptionEnabledInRoom = false;
  fake.emit(
    SDK_ROOM_STATE,
    event({
      type: "m.room.encryption",
      eventId: "$runtime-encryption:example.org",
    }),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(fatal, [
    {
      code: "matrix_invariant",
      message: `Configured Matrix room ${ROOM_ID} is no longer encrypted`,
    },
  ]);
  await adapter.stop();
});

void test("sends only one ordinary top-level text event with the supplied transaction ID", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const part = {
    roomId: ROOM_ID,
    inboundEventId: "$inbound:example.org",
    responseKind: "agent",
    partNumber: 1,
    partCount: 1,
    transactionId: "mab1_transaction",
    content: {
      msgtype: "m.text",
      body: "reply",
      "m.relates_to": { "m.in_reply_to": { event_id: "$old:example.org" } },
    },
  } as unknown as RenderedMatrixPart;

  await adapter.sendMessage(part);
  assert.deepEqual(fake.sent, [
    {
      roomId: ROOM_ID,
      content: {
        msgtype: "m.text",
        body: "reply",
        format: "org.matrix.custom.html",
        formatted_body: "<p>reply</p>",
      },
      transactionId: "mab1_transaction",
    },
  ]);
});

void test("sends Markdown as the standard Matrix formatted-body representation", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const part: RenderedMatrixPart = {
    roomId: ROOM_ID,
    inboundEventId: "$markdown-inbound:example.org",
    responseKind: "agent",
    partNumber: 1,
    partCount: 1,
    transactionId: "mab1_markdown_transaction",
    content: { msgtype: "m.text", body: "_hi_" },
  };

  await adapter.sendMessage(part);
  assert.deepEqual(fake.sent[0]?.content, {
    msgtype: "m.text",
    body: "_hi_",
    format: "org.matrix.custom.html",
    formatted_body: "<p><em>hi</em></p>",
  });
});

void test("sends escaped HTML and edits the returned event with stable transaction IDs", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const formattedBody = matrixHtml`<p>${'<unsafe & quoted "text" \''}</p>`;
  const initial = {
    roomId: ROOM_ID,
    transactionId: "html-initial",
    body: "<unsafe & quoted>",
    formattedBody,
  };
  const eventId = await adapter.sendHtmlMessage(initial);
  assert.equal(eventId, "$sent:example.org");
  assert.deepEqual(fake.sent[0], {
    roomId: ROOM_ID,
    transactionId: "html-initial",
    content: {
      msgtype: "m.text",
      body: "<unsafe & quoted>",
      format: "org.matrix.custom.html",
      formatted_body: "<p>&lt;unsafe &amp; quoted &quot;text&quot; &#39;</p>",
    },
  });

  const edit = {
    ...initial,
    transactionId: "html-edit",
    body: "updated",
    targetEventId: eventId,
  };
  fake.sendError = { httpStatus: 503 };
  await assert.rejects(
    () => adapter.sendHtmlMessage(edit),
    (error: unknown) => error instanceof MatrixAdapterError && error.failure.retryable,
  );
  fake.sendError = undefined;
  assert.equal(await adapter.sendHtmlMessage(edit), eventId);
  assert.deepEqual(
    fake.sent.slice(1).map((send) => send.transactionId),
    ["html-edit", "html-edit"],
  );
  assert.deepEqual(fake.sent[2]?.content, {
    msgtype: "m.text",
    body: "* updated",
    format: "org.matrix.custom.html",
    formatted_body: "* <p>&lt;unsafe &amp; quoted &quot;text&quot; &#39;</p>",
    "m.new_content": {
      msgtype: "m.text",
      body: "updated",
      format: "org.matrix.custom.html",
      formatted_body: "<p>&lt;unsafe &amp; quoted &quot;text&quot; &#39;</p>",
    },
    "m.relates_to": { rel_type: "m.replace", event_id: eventId },
  });
});

void test("HTML edit byte accounting matches the wire payload at the message-size limit", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const targetEventId = `$${"x".repeat(254)}`;
  const formattedBody = matrixHtml`<p>😀 &amp; result</p>`;
  const limit = DEFAULT_LIMITS.maxMatrixMessageBytes;
  const overhead = matrixHtmlContentBytes({ body: "", formattedBody }, targetEventId);
  const body = "x".repeat(Math.floor((limit - overhead) / 2));
  const message = {
    roomId: ROOM_ID,
    transactionId: "limit-edit",
    body,
    formattedBody,
    targetEventId,
  };

  await adapter.sendHtmlMessage(message);
  const content = fake.sent[0]?.content;
  const wireBytes = Buffer.byteLength(JSON.stringify(content), "utf8");
  assert.equal(matrixHtmlContentBytes(message, targetEventId), wireBytes);
  assert(wireBytes <= limit && wireBytes >= limit - 1);
  assert.equal(content?.formatted_body, `* ${formattedBody}`);
  // One extra ASCII character occurs in both the outer and replacement body.
  assert(matrixHtmlContentBytes({ ...message, body: `${body}x` }, targetEventId) > limit);
});

void test("Matrix HTML wire content preserves an indented result disclosure on send and edit", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const formattedBody = matrixHtml`<p>🔧 Read(file)</p><blockquote><details><summary><code>first</code></summary><pre><code>first&#10;second</code></pre></details></blockquote>`;
  const message = {
    roomId: ROOM_ID,
    transactionId: "result-send",
    body: "[completed] 🔧 Read(file)\nfirst",
    formattedBody,
  };
  const eventId = await adapter.sendHtmlMessage(message);
  await adapter.sendHtmlMessage({
    ...message,
    transactionId: "result-edit",
    targetEventId: eventId,
  });
  assert.equal(fake.sent[0]?.content.formatted_body, formattedBody);
  assert.equal(fake.sent[1]?.content.formatted_body, `* ${formattedBody}`);
  assert.deepEqual(fake.sent[1]?.content["m.new_content"], {
    msgtype: "m.text",
    body: message.body,
    format: "org.matrix.custom.html",
    formatted_body: formattedBody,
  });
});

void test("HTML sends enforce configured rooms and required encryption", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const message = {
    roomId: OTHER_ROOM_ID,
    transactionId: "html-other",
    body: "text",
    formattedBody: matrixHtml`<p>text</p>`,
  };
  await assert.rejects(() => adapter.sendHtmlMessage(message), /not configured/u);
  assert.equal(fake.sent.length, 0);

  const required = requiredAdapterFor(fake);
  await assert.rejects(() => required.sendHtmlMessage({ ...message, roomId: ROOM_ID }), /encryption is not ready/u);
  assert.equal(fake.sent.length, 0);
});

void test("required outbound responses use the validated SDK encryption path and never fall back", async () => {
  const fake = readyClient();
  fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
  const adapter = requiredAdapterFor(fake);
  await adapter.initializeCrypto(CRYPTO_STATE);
  await adapter.start();

  const part = {
    roomId: ROOM_ID,
    inboundEventId: "$inbound-encrypted:example.org",
    responseKind: "agent",
    partNumber: 1,
    partCount: 1,
    transactionId: "mab1_encrypted_transaction",
    content: { msgtype: "m.text", body: "encrypted reply" },
  } as unknown as RenderedMatrixPart;
  await adapter.sendMessage(part);
  assert.equal(fake.sent.length, 1);

  const fatal: FatalErrorRecord[] = [];
  adapter.onFatalError((error) => fatal.push(error));
  fake.sendError = {
    name: "RustCryptoError",
    message: "private encryption failure",
  };
  await assert.rejects(
    () =>
      adapter.sendMessage({
        ...part,
        transactionId: "mab1_no_plaintext_fallback",
      }),
    /encrypted message delivery failed/u,
  );
  assert.equal(fake.sent.length, 2);
  assert.deepEqual(fatal, [
    {
      code: "matrix_invariant",
      message: "Matrix encrypted message delivery failed",
    },
  ]);
  await adapter.stop();
});

void test("sends 30-second typing updates and an unthreaded m.read receipt", async () => {
  const fake = readyClient();
  const eventObject = { id: "$read:example.org" };
  fake.rooms.set(ROOM_ID, {
    ...room(),
    findEventById: (eventId: string) => (eventId === "$read:example.org" ? eventObject : undefined),
  });
  const adapter = adapterFor(fake);

  await adapter.sendTyping(ROOM_ID, true, 30_000);
  await adapter.sendTyping(ROOM_ID, false, 30_000);
  await adapter.sendReadReceipt(ROOM_ID, "$read:example.org");

  assert.deepEqual(fake.typing, [
    { roomId: ROOM_ID, isTyping: true, timeoutMs: 30_000 },
    { roomId: ROOM_ID, isTyping: false, timeoutMs: 30_000 },
  ]);
  assert.deepEqual(fake.receipts, [
    {
      event: eventObject,
      receiptType: "m.read",
      unthreaded: true,
    },
  ]);
});

void test("normalizes retryability and server retry-delay metadata without retrying", async () => {
  const rateLimited = classifyMatrixError({
    httpStatus: 429,
    errcode: "M_LIMIT_EXCEEDED",
    data: { retry_after_ms: 1500 },
  });
  assert.equal(rateLimited.kind, "transient");
  assert.equal(rateLimited.retryable, true);
  assert.equal(rateLimited.retryAfterMs, 1500);

  const serverFailure = classifyMatrixError({
    httpStatus: 503,
    httpHeaders: new Headers({ "Retry-After": "3" }),
  });
  assert.equal(serverFailure.kind, "transient");
  assert.equal(serverFailure.retryAfterMs, 3000);
  assert.equal(serverFailure.sdkRetryable, true);

  const timeout = classifyMatrixError({ httpStatus: 408 });
  assert.equal(timeout.kind, "transient");
  assert.equal(timeout.retryable, true);
  const abortedRequest = classifyMatrixError({ name: "AbortError" });
  assert.equal(abortedRequest.kind, "transient");
  assert.equal(abortedRequest.retryable, true);

  const forbidden = classifyMatrixError({
    httpStatus: 403,
    errcode: "M_FORBIDDEN",
  });
  assert.equal(forbidden.kind, "permanent");
  assert.equal(forbidden.retryable, false);

  const fake = readyClient();
  fake.sendError = { httpStatus: 503 };
  const adapter = adapterFor(fake);
  await assert.rejects(
    () =>
      adapter.sendMessage({
        roomId: ROOM_ID,
        inboundEventId: "$inbound:example.org",
        responseKind: "error",
        partNumber: 1,
        partCount: 1,
        transactionId: "mab1_retry-once",
        content: { msgtype: "m.text", body: "reply" },
      }),
    (error: unknown) =>
      error instanceof MatrixAdapterError && error.failure.kind === "transient" && error.failure.retryable,
  );
  assert.equal(fake.sent.length, 1);
});

void test("exposes reconnect state without taking over SDK backoff and shuts down cleanly", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const states: string[] = [];
  const fatal: FatalErrorRecord[] = [];
  adapter.onSyncState((change) => states.push(change.state));
  adapter.onFatalError((error) => fatal.push(error));
  await adapter.start();

  fake.emit(SDK_SYNC, "RECONNECTING", "SYNCING");
  fake.emit(SDK_SYNC, "CATCHUP", "RECONNECTING");
  assert.deepEqual(states, ["PREPARED", "RECONNECTING", "CATCHUP"]);
  assert.deepEqual(fatal, []);

  adapter.stopIntake();
  fake.emit(SDK_EVENT, event({ eventId: "$after-stop:example.org" }));

  await adapter.stop();
  await adapter.stop();
  assert.equal(fake.stopCalls, 1);
  assert.equal(adapter.lifecycle, "stopped");
  assert.equal(
    [...fake.listeners.values()].reduce((count, set) => count + set.size, 0),
    0,
  );
});

void test("permanent initial sync errors reject startup immediately", async () => {
  const fake = readyClient();
  fake.startClientAction = () => {
    fake.emit(SDK_SYNC, "ERROR", null, {
      error: { errcode: "M_UNKNOWN_TOKEN" },
    });
  };
  const fatal: FatalErrorRecord[] = [];
  const adapter = adapterFor(fake);
  adapter.onFatalError((error) => fatal.push(error));
  await assert.rejects(
    () => adapter.start(),
    (error: unknown) => error instanceof MatrixAdapterError && error.failure.kind === "permanent",
  );
  assert.equal(fake.startCalls, 1);
  assert.equal(fake.stopCalls, 1);
  assert.equal(fatal.length, 1);
});

void test("transient reconnecting and error states do not reject startup", async () => {
  const fake = readyClient();
  const records: Array<{
    readonly event: string;
    readonly fields: DiagnosticFields;
  }> = [];
  fake.startClientAction = () => {
    fake.emit(SDK_SYNC, "RECONNECTING", null, { error: { httpStatus: 503 } });
    fake.emit(SDK_SYNC, "ERROR", "RECONNECTING", {
      error: { httpStatus: 503 },
    });
    fake.emit(SDK_SYNC, "PREPARED", "ERROR", {
      nextSyncToken: "startup-recovered",
    });
  };
  const adapter = createMatrixClientAdapter(CONFIG, "access-token", {
    client: fake,
    diagnostics: captureDiagnostics(records),
  });
  const fatal: string[] = [];
  adapter.onFatalError((error) => fatal.push(error.code));

  await adapter.start();
  assert.deepEqual(fatal, []);
  assert.deepEqual(
    records.map((record) => record.event),
    ["matrix-connection-lost", "matrix-reconnect-retry", "matrix-connection-restored"],
  );
  assert.equal(records[0]?.fields.startupCompleted, false);
  assert.equal(records[0]?.fields.httpStatus, 503);
  await adapter.stop();
});

void test("runtime transient failures, including repeated SDK error states, preserve the adapter and restore once", async () => {
  const fake = readyClient();
  const records: Array<{
    readonly event: string;
    readonly fields: DiagnosticFields;
  }> = [];
  const batches: MatrixSyncBatch[] = [];
  const adapter = createMatrixClientAdapter(CONFIG, "access-token", {
    client: fake,
    diagnostics: captureDiagnostics(records),
  });
  adapter.onSyncBatch((batch) => {
    batches.push(batch);
  });
  const fatal: FatalErrorRecord[] = [];
  adapter.onFatalError((error) => fatal.push(error));
  await adapter.start();

  fake.emit(SDK_SYNC, "RECONNECTING", "SYNCING", {
    error: { httpStatus: 503 },
  });
  fake.emit(SDK_SYNC, "ERROR", "RECONNECTING", { error: { httpStatus: 503 } });
  fake.emit(SDK_SYNC, "ERROR", "ERROR", { error: { httpStatus: 503 } });
  assert.deepEqual(fatal, []);
  assert.equal(fake.stopCalls, 0);

  fake.emit(
    SDK_EVENT,
    event({
      eventId: "$recovered:example.org",
      content: {
        msgtype: "m.text",
        body: "after recovery",
      },
    }),
  );
  fake.emit(SDK_SYNC, "SYNCING", "ERROR", {
    nextSyncToken: "recovered-cursor",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(batches.length, 2);
  assert.deepEqual(
    batches[1]?.rooms.flatMap((room) => room.timeline).map((item) => item.eventId),
    ["$recovered:example.org"],
  );
  assert.deepEqual(
    records.map((record) => record.event),
    ["matrix-connection-lost", "matrix-reconnect-retry", "matrix-connection-restored"],
  );
  const diagnosticText = JSON.stringify(records);
  assert.equal(diagnosticText.includes("https://"), false);
  assert.equal(diagnosticText.includes("recovered-cursor"), false);
  assert.equal(diagnosticText.includes("$recovered"), false);
  assert.equal(diagnosticText.includes("temporary"), false);
  assert.equal(diagnosticText.includes("Error"), false);
  assert.equal(records.at(-1)?.fields.failureCount, 3);
  await adapter.stop();
  assert.equal(fake.stopCalls, 1);
});

void test("does not clear an outage when another failure arrives during durable batch handling", async () => {
  const fake = readyClient();
  const records: Array<{
    readonly event: string;
    readonly fields: DiagnosticFields;
  }> = [];
  let releaseBatch: (() => void) | undefined;
  let batchStarted: (() => void) | undefined;
  let batchCount = 0;
  const batchEntered = new Promise<void>((resolve) => {
    batchStarted = resolve;
  });
  const adapter = createMatrixClientAdapter(CONFIG, "access-token", {
    client: fake,
    diagnostics: captureDiagnostics(records),
  });
  adapter.onSyncBatch(async () => {
    batchCount += 1;
    if (batchCount === 2) {
      batchStarted?.();
      await new Promise<void>((resolve) => {
        releaseBatch = resolve;
      });
    }
  });
  await adapter.start();

  fake.emit(SDK_SYNC, "RECONNECTING", "SYNCING", {
    error: { httpStatus: 503 },
  });
  fake.emit(SDK_SYNC, "SYNCING", "RECONNECTING", {
    nextSyncToken: "first-recovery",
  });
  await batchEntered;
  fake.emit(SDK_SYNC, "RECONNECTING", "SYNCING", {
    error: { httpStatus: 503 },
  });
  releaseBatch?.();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(
    records.some((record) => record.event === "matrix-connection-restored"),
    false,
  );
  fake.emit(SDK_SYNC, "SYNCING", "RECONNECTING", {
    nextSyncToken: "second-recovery",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    records.map((record) => record.event),
    ["matrix-connection-lost", "matrix-reconnect-retry", "matrix-connection-restored"],
  );
  assert.equal(records.at(-1)?.fields.failureCount, 2);
  await adapter.stop();
});

void test("sync.unexpectedError remains fatal during runtime", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const fatal: FatalErrorRecord[] = [];
  adapter.onFatalError((error) => fatal.push(error));
  await adapter.start();

  fake.emit("sync.unexpectedError", new Error("unsafe local processing failure"));
  assert.deepEqual(fatal, [
    {
      code: "matrix_transport",
      message: "Matrix sync failed during local processing",
    },
  ]);
  await adapter.stop();
});

void test("permanent authentication and unsolicited stop states remain fatal", async () => {
  const authFailure = readyClient();
  authFailure.startClientAction = () => {
    authFailure.emit(SDK_SYNC, "ERROR", null, {
      error: { errcode: "M_UNKNOWN_TOKEN" },
    });
  };
  const authAdapter = adapterFor(authFailure);
  const authFatal: FatalErrorRecord[] = [];
  authAdapter.onFatalError((error) => authFatal.push(error));
  await assert.rejects(() => authAdapter.start(), /Matrix sync failed/u);
  assert.equal(authFatal.length, 1);
  assert.equal(authFatal[0]?.code, "startup");

  const stopped = readyClient();
  const stoppedAdapter = adapterFor(stopped);
  const stoppedFatal: FatalErrorRecord[] = [];
  stoppedAdapter.onFatalError((error) => stoppedFatal.push(error));
  await stoppedAdapter.start();
  stopped.emit(SDK_SYNC, "STOPPED", "SYNCING");
  assert.deepEqual(stoppedFatal, [
    {
      code: "matrix_transport",
      message: "Matrix sync stopped unexpectedly",
    },
  ]);
  await stoppedAdapter.stop();
});

void test("shutdown during a transient outage emits no false restoration", async () => {
  const fake = readyClient();
  const records: Array<{
    readonly event: string;
    readonly fields: DiagnosticFields;
  }> = [];
  const adapter = createMatrixClientAdapter(CONFIG, "access-token", {
    client: fake,
    diagnostics: captureDiagnostics(records),
  });
  await adapter.start();
  fake.emit(SDK_SYNC, "RECONNECTING", "SYNCING", {
    error: { httpStatus: 503 },
  });
  await adapter.stop();
  fake.emit(SDK_SYNC, "SYNCING", "RECONNECTING", {
    nextSyncToken: "late-cursor",
  });
  assert.deepEqual(
    records.map((record) => record.event),
    ["matrix-connection-lost"],
  );
  assert.equal(fake.stopCalls, 1);
});

for (const encryption of ["disabled", "required"] as const) {
  void test(`${encryption} live HTML sends retain whitespace-only and definition-only chunks`, async () => {
    const fake = readyClient();
    const adapter = encryption === "required" ? requiredAdapterFor(fake) : adapterFor(fake);
    if (encryption === "required") {
      fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
      await adapter.initializeCrypto(CRYPTO_STATE);
    }
    await adapter.start();
    const routing = { threadRootEventId: "$root", threadInReplyToEventId: "$reply" };
    const measure = (rendered: MatrixHtmlBody): number => matrixHtmlContentBytes({ ...rendered, ...routing });
    const link = "[" + "a".repeat(378) + "](https://example.org)";
    const text = link + " " + link;
    const limit = measure(renderMatrixText(link));
    const chunks = renderMatrixTextChunks(text, limit, measure);
    assert.deepEqual(
      chunks.map(({ body }) => body),
      [link, " ", link],
    );
    chunks.push(renderMatrixText("[ref]: https://example.org\n"));
    for (const [index, chunk] of chunks.entries()) {
      await adapter.sendHtmlMessage({
        ...routing,
        ...chunk,
        roomId: ROOM_ID,
        transactionId: `empty-html-${index}`,
        formattedBody: chunk.formattedBody as MatrixSafeHtml,
      });
    }
    assert.equal(fake.sent.length, chunks.length);
    assert.equal(
      fake.sent
        .slice(0, 3)
        .map(({ content }) => content.body)
        .join(""),
      text,
    );
    assert.ok(fake.sent.every(({ content }) => Buffer.byteLength(JSON.stringify(content)) <= limit));
    await adapter.stop();
  });

  void test(`${encryption} adapter sends reference-aware multipart HTML without re-rendering each part`, async () => {
    const fake = readyClient();
    const adapter = encryption === "required" ? requiredAdapterFor(fake) : adapterFor(fake);
    if (encryption === "required") {
      fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
      await adapter.initializeCrypto(CRYPTO_STATE);
    }
    await adapter.start();
    const text = "[Read more][ref]\n\n" + "Other paragraph.\n\n".repeat(50) + "[ref]: https://example.org\n";
    const parts = renderMatrixResponse({
      roomId: ROOM_ID,
      inboundEventId: "$input",
      threadRootEventId: "$root",
      outcome: { kind: "agent", text },
      maxOutputBytes: 4096,
      maxMatrixMessageBytes: 512,
    });
    assert.ok(parts.length > 1);
    assert.equal(parts[0]?.content.body.includes("[ref]:"), false);
    for (const part of parts) await adapter.sendMessage(part);
    assert.match(String(fake.sent[0]?.content.formatted_body), /<a href="https:\/\/example.org">Read more<\/a>/u);
    for (const [index, send] of fake.sent.entries()) {
      assert.equal(send.content.formatted_body, parts[index]?.formattedBody);
      assert.ok(Buffer.byteLength(JSON.stringify(send.content)) <= 512);
    }
    await adapter.stop();
  });

  void test(`${encryption} adapter preserves threads for multipart text, HTML edits, activity and synthetic responses`, async () => {
    const fake = readyClient();
    const adapter = encryption === "required" ? requiredAdapterFor(fake) : adapterFor(fake);
    if (encryption === "required") {
      fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
      await adapter.initializeCrypto(CRYPTO_STATE);
    }
    await adapter.start();
    const routing = { threadRootEventId: "$thread-root", threadInReplyToEventId: "$thread-follow-up" };
    const request = {
      roomId: ROOM_ID,
      inboundEventId: "$input",
      ...routing,
      maxOutputBytes: 4096,
      maxMatrixMessageBytes: 512,
    };
    const parts = renderMatrixResponse({ ...request, outcome: { kind: "agent", text: '<&😀"'.repeat(200) } });
    assert.ok(parts.length > 1);
    for (const part of parts) await adapter.sendMessage(part);
    for (const [index, send] of fake.sent.entries()) {
      assert.deepEqual(send.content["m.relates_to"], parts[index]?.content["m.relates_to"]);
      assert.equal(send.transactionId, parts[index]?.transactionId);
      assert.ok(Buffer.byteLength(JSON.stringify(send.content)) <= 512);
    }
    const activity = {
      roomId: ROOM_ID,
      transactionId: "thread-activity-original",
      ...routing,
      body: "💭 Working\n[completed] 🔧 Read(file)",
      formattedBody: matrixHtml`<p>💭 Working</p><p>🔧 Read(file)</p>`,
    };
    const originalId = await adapter.sendHtmlMessage(activity);
    const edit = {
      ...activity,
      transactionId: "thread-activity-archive",
      targetEventId: originalId,
      formattedBody: matrixHtml`<details><summary>Past agent events (2)</summary><p>💭 Working</p><p>🔧 Read(file)</p></details>`,
    };
    fake.sendError = { httpStatus: 503 };
    await assert.rejects(
      () => adapter.sendHtmlMessage(edit),
      (error: unknown) => error instanceof MatrixAdapterError && error.failure.retryable,
    );
    fake.sendError = undefined;
    await adapter.sendHtmlMessage(edit);
    const attempts = fake.sent.slice(-2);
    assert.deepEqual(attempts[0], attempts[1]);
    const content = attempts[1]!.content;
    assert.deepEqual(content["m.relates_to"], { rel_type: "m.replace", event_id: originalId });
    assert.deepEqual(
      (content["m.new_content"] as Record<string, unknown>)["m.relates_to"],
      matrixThreadRelation(routing),
    );
    assert.equal(matrixHtmlContentBytes(edit, originalId), Buffer.byteLength(JSON.stringify(content)));
    for (const kind of [
      "unknown_thread",
      "empty",
      "busy",
      "oversized",
      "reset",
      "prompt_usage",
      "steer_usage",
      "steering_idle",
      "steering_unavailable",
      "steering_failed",
      "timeout",
      "max_tokens",
      "max_turn_requests",
      "refusal",
      "cancelled",
      "error",
    ] as const) {
      const [part] = renderMatrixResponse({ ...request, outcome: { kind } });
      assert.ok(part);
      await adapter.sendMessage(part);
      assert.equal(fake.sent.at(-1)?.content.body, RESPONSE_TEXT[kind]);
      assert.deepEqual(fake.sent.at(-1)?.content["m.relates_to"], matrixThreadRelation(routing));
    }
    const [guidance] = renderMatrixResponse({
      roomId: ROOM_ID,
      inboundEventId: "$reset",
      maxOutputBytes: 256,
      maxMatrixMessageBytes: 512,
      outcome: { kind: "thread_reset_guidance" },
    });
    assert.ok(guidance);
    await adapter.sendMessage(guidance);
    assert.equal(fake.sent.at(-1)?.content.body, RESPONSE_TEXT.thread_reset_guidance);
    assert.equal(fake.sent.at(-1)?.content["m.relates_to"], undefined);
    await adapter.stop();
  });
}

void test("thread text, edits and synthetic guidance fail closed before required encryption readiness", async () => {
  const fake = readyClient();
  const adapter = requiredAdapterFor(fake);
  const [part] = renderMatrixResponse({
    roomId: ROOM_ID,
    inboundEventId: "$input",
    threadRootEventId: "$root",
    outcome: { kind: "unknown_thread" },
    maxOutputBytes: 256,
    maxMatrixMessageBytes: 512,
  });
  assert.ok(part);
  await assert.rejects(() => adapter.sendMessage(part), /encryption is not ready/);
  await assert.rejects(
    () =>
      adapter.sendHtmlMessage({
        roomId: ROOM_ID,
        transactionId: "thread-edit",
        threadRootEventId: "$root",
        targetEventId: "$original",
        body: "updated",
        formattedBody: matrixHtml`<p>updated</p>`,
      }),
    /encryption is not ready/,
  );
  const [guidance] = renderMatrixResponse({
    roomId: ROOM_ID,
    inboundEventId: "$reset",
    outcome: { kind: "thread_reset_guidance" },
    maxOutputBytes: 256,
    maxMatrixMessageBytes: 512,
  });
  assert.ok(guidance);
  await assert.rejects(() => adapter.sendMessage(guidance), /encryption is not ready/);
  assert.equal(fake.sent.length, 0);
});

void test("thread encryption failures never retry as plaintext for text or edits", async () => {
  for (const kind of ["text", "edit"] as const) {
    const fake = readyClient();
    fake.rooms.set(ROOM_ID, room(ROOM_ID, "join", true));
    const adapter = requiredAdapterFor(fake);
    await adapter.initializeCrypto(CRYPTO_STATE);
    await adapter.start();
    fake.sendError = { name: "RustCryptoError", message: "encryption failure" };
    const [part] = renderMatrixResponse({
      roomId: ROOM_ID,
      inboundEventId: "$input",
      threadRootEventId: "$root",
      outcome: { kind: "unknown_thread" },
      maxOutputBytes: 256,
      maxMatrixMessageBytes: 512,
    });
    assert.ok(part);
    await assert.rejects(
      () =>
        kind === "text"
          ? adapter.sendMessage(part)
          : adapter.sendHtmlMessage({
              roomId: ROOM_ID,
              transactionId: "encrypted-edit",
              threadRootEventId: "$root",
              targetEventId: "$original",
              body: "updated",
              formattedBody: matrixHtml`<p>updated</p>`,
            }),
      /encrypted message delivery failed/,
    );
    assert.equal(fake.sent.length, 1);
    await adapter.stop();
  }
});

void test("malformed output routing and unconfigured thread rooms never reach the SDK", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const [part] = renderMatrixResponse({
    roomId: ROOM_ID,
    inboundEventId: "$input",
    outcome: { kind: "busy" },
    maxOutputBytes: 256,
    maxMatrixMessageBytes: 512,
  });
  assert.ok(part);
  await assert.rejects(
    () => adapter.sendMessage({ ...part, threadRootEventId: "invalid" }),
    /thread routing is invalid/,
  );
  await assert.rejects(
    () => adapter.sendMessage({ ...part, threadInReplyToEventId: "$reply" }),
    /thread routing is invalid/,
  );
  await assert.rejects(
    () => adapter.sendMessage({ ...part, roomId: OTHER_ROOM_ID, threadRootEventId: "$root" }),
    /not configured/,
  );
  await assert.rejects(
    () =>
      adapter.sendHtmlMessage({
        roomId: ROOM_ID,
        transactionId: "bad-thread",
        threadRootEventId: "$root",
        threadInReplyToEventId: "invalid",
        body: "text",
        formattedBody: matrixHtml`<p>text</p>`,
      }),
    /thread routing is invalid/,
  );
  assert.equal(fake.sent.length, 0);
});

void test("thread edit envelopes fit exactly at the byte boundary with maximum-length IDs", async () => {
  const fake = readyClient();
  const adapter = adapterFor(fake);
  const routing = { threadRootEventId: `$${"r".repeat(254)}`, threadInReplyToEventId: `$${"f".repeat(254)}` };
  const targetEventId = `$${"e".repeat(254)}`;
  const formattedBody = matrixHtml`<p>😀 &amp; updated</p>`;
  const overhead = matrixHtmlContentBytes({ ...routing, body: "", formattedBody }, targetEventId);
  const limit = overhead + 100;
  const message = {
    roomId: ROOM_ID,
    transactionId: "thread-boundary-edit",
    ...routing,
    targetEventId,
    body: "x".repeat(50),
    formattedBody,
  };
  await adapter.sendHtmlMessage(message);
  assert.equal(matrixHtmlContentBytes(message, targetEventId), limit);
  assert.equal(Buffer.byteLength(JSON.stringify(fake.sent[0]?.content)), limit);
  assert.equal(matrixHtmlContentBytes({ ...message, body: `${message.body}x` }, targetEventId), limit + 2);
});

void test("real SDK older initial snapshot preserves completion for subsequent incremental replay", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "matrix-sdk-completed-replay-"));
  const identity = { homeserver: CONFIG.homeserver, userId: CONFIG.userId, deviceId: CONFIG.deviceId };
  const store = await openBridgeStateStore({ stateDir, identity });
  await store.establishInitialBaseline([
    { roomId: ROOM_ID, eventIds: ["$older:example.org", "$completed:example.org"] },
  ]);
  const received: InboundMatrixEvent[] = [];
  const config = { ...CONFIG_WITH_INITIAL_LIMIT, stateDir };
  const coordinator = new MatrixSyncCoordinator({
    config,
    stateStore: store,
    clock: systemClock,
    onFatal: () => assert.fail("unexpected replay failure"),
    bridge: {
      openIntake() {},
      enableDispatch() {},
      async handleTimelineEvent(event, terminal) {
        received.push(event);
        await terminal?.();
      },
    },
  });
  let release!: () => void;
  const initialHandled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createRealSdkHttpHarness({
    initialEventId: "$older:example.org",
    incrementalEventId: "$completed:example.org",
    beforeIncremental: () => initialHandled,
  });
  try {
    await withFetch(harness.fetch, async () => {
      const adapter = createMatrixClientAdapter(config, "runtime-test-token");
      adapter.onSyncBatch(async (batch) => {
        await coordinator.handleBatch(batch);
        if (batch.phase === "initial") release();
      });
      try {
        await adapter.whoAmI();
        await adapter.start();
        const deadline = Date.now() + 5000;
        while (harness.syncRequests.length < 3 && Date.now() < deadline)
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        assert.ok(harness.syncRequests.length >= 3);
        await coordinator.flush();
        assert.deepEqual(received, []);
        assert.equal(store.isEventCompleted(ROOM_ID, "$completed:example.org"), true);
      } finally {
        release();
        await adapter.stop();
        await coordinator.flush();
      }
    });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
