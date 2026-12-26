import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  acquireStateLock,
  ConfigurationError,
  DEFAULT_LIMITS,
  type MessageDelivery,
  loadConfigurationText,
  openPrivateStateFile,
  parseConfigText,
  readAccessTokenFile,
  validateConfiguration,
} from "./config.js";

async function withTemporaryRoot<T>(callback: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "matrix-acp-config-"));
  try {
    return await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function validConfigText(
  root: string,
  options: {
    readonly stateDir?: string;
    readonly tokenFile?: string;
    readonly cwd?: string;
  } = {},
): string {
  const stateDir = options.stateDir ?? join(root, "state");
  const tokenFile = options.tokenFile ?? join(root, "access-token");
  const cwd = options.cwd ?? root;
  return [
    `state_dir = ${tomlString(stateDir)}`,
    "",
    "[matrix]",
    'homeserver = "https://matrix.example.test"',
    'user_id = "@bridge:example.test"',
    'device_id = "BRIDGEDEVICE"',
    `access_token_file = ${tomlString(tokenFile)}`,
    'allowed_rooms = ["!room:example.test"]',
    'allowed_senders = ["@alice:example.test", "@bob:example.test"]',
    'encryption = "disabled"',
    "",
    "[acp]",
    `cwd = ${tomlString(cwd)}`,
  ].join("\n");
}

async function expectConfigurationError(action: () => unknown): Promise<ConfigurationError> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof ConfigurationError, `expected ConfigurationError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a ConfigurationError");
}

async function writeToken(path: string, content: string | Uint8Array, mode = 0o400): Promise<void> {
  try {
    await chmod(path, 0o600);
  } catch {
    // The file may not exist yet.
  }
  await writeFile(path, content);
  await chmod(path, mode);
}

void test("parses the documented shape and applies every default limit", () => {
  const config = parseConfigText(validConfigText("/tmp/matrix-acp-config-state"));

  assert.deepEqual(config.limits, DEFAULT_LIMITS);
  assert.equal(config.matrix.responseMode, "room");
  assert.equal(config.matrix.defaultMessageDelivery, "prompt");
  assert.equal(config.stateDir, "/tmp/matrix-acp-config-state/state");
  assert.deepEqual(config.matrix.allowedRooms, ["!room:example.test"]);
  assert.deepEqual(config.matrix.allowedSenders, ["@alice:example.test", "@bob:example.test"]);
});

void test("parses operator-supplied limits and TOML comments", () => {
  const source = `${validConfigText("/tmp/matrix-acp-config-state")}\n\n[limits]\nmax_input_bytes = 1_000 # byte limit\nmax_output_bytes = 20\nmax_matrix_message_bytes = 64\nmax_activity_events_per_message = 7\nmax_queued_turns_per_conversation = 2\nmax_concurrent_prompts = 1\nmax_turn_seconds = 2_147_483\nshutdown_grace_seconds = 1\nstartup_timeout_seconds = 120\nmax_catchup_age_seconds = 120\nmax_catchup_events_per_room = 3\n`;
  const config = parseConfigText(source);

  assert.deepEqual(config.limits, {
    maxInputBytes: 1000,
    maxOutputBytes: 20,
    maxMatrixMessageBytes: 64,
    maxActivityEventsPerMessage: 7,
    maxQueuedTurnsPerConversation: 2,
    maxConcurrentPrompts: 1,
    maxTurnSeconds: 2_147_483,
    shutdownGraceSeconds: 1,
    startupTimeoutSeconds: 120,
    initialSyncTimelineLimit: 100,
    maxCatchupAgeSeconds: 120,
    maxCatchupEventsPerRoom: 3,
  });
});

void test("sanitizes malformed TOML parser failures", async () => {
  const secret = "super-secret-config-value";
  const error = await expectConfigurationError(() => parseConfigText(`state_dir = "${secret}\n`));

  assert.equal(error.message, "Invalid TOML configuration");
  assert.doesNotMatch(error.message, new RegExp(secret));
});

void test("rejects duplicate and unknown TOML structure", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  const duplicateKey = valid.replace(
    `state_dir = ${tomlString("/tmp/matrix-acp-config-state/state")}\n`,
    `state_dir = ${tomlString("/tmp/matrix-acp-config-state/state")}\nstate_dir = "/tmp/other"\n`,
  );

  for (const source of [
    duplicateKey,
    `${valid}\n[matrix]\n`,
    `${valid}\n[unknown]\nkey = "value"\n`,
    `${valid}\nunknown_key = true\n`,
    `${valid.replace('encryption = "disabled"', "encryption = 1")}`,
    `${valid.replace('allowed_rooms = ["!room:example.test"]', 'allowed_rooms = ["!room:example.test", 1]')}`,
    `${valid}\n[limits]\nmax_input_bytes = "16384"\n`,
  ]) {
    await expectConfigurationError(() => parseConfigText(source));
  }
});

void test("accepts both encryption modes and rejects invalid identifiers or modes", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  assert.equal(
    parseConfigText(valid.replace('encryption = "disabled"', 'encryption = "required"')).matrix.encryption,
    "required",
  );
  const invalidSources = [
    valid.replace('user_id = "@bridge:example.test"', 'user_id = "Bridge"'),
    valid.replace('allowed_rooms = ["!room:example.test"]', 'allowed_rooms = ["#room:example.test"]'),
    valid.replace('allowed_senders = ["@alice:example.test", "@bob:example.test"]', "allowed_senders = []"),
    valid.replace(
      'allowed_senders = ["@alice:example.test", "@bob:example.test"]',
      'allowed_senders = ["@alice:example.test", "@alice:example.test"]',
    ),
    valid.replace('device_id = "BRIDGEDEVICE"', 'device_id = "device id"'),
    valid.replace('encryption = "disabled"', 'encryption = "future-mode"'),
  ];

  for (const source of invalidSources) {
    await expectConfigurationError(() => parseConfigText(source));
  }
});

void test("accepts both room ID formats without relaxing user ID validation", () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  const legacyRoom = "!room:example.test";
  const v12Room = "!Rqnc-F-dvnEYJTyHq_iKxU2bZ1CI92-kuZq3a5lr5Zg";
  const withRooms = (rooms: readonly string[]) =>
    valid.replace(`allowed_rooms = ${JSON.stringify([legacyRoom])}`, `allowed_rooms = ${JSON.stringify(rooms)}`);

  assert.deepEqual(parseConfigText(withRooms([legacyRoom, v12Room])).matrix.allowedRooms, [legacyRoom, v12Room]);
  for (const invalid of [
    "!",
    "!room",
    "!room:",
    "!:example.test",
    `${v12Room}=`,
    `${v12Room}\n`,
    v12Room.slice(0, -1),
    `${v12Room.slice(0, -1)}h`, // nonzero base64 pad bits
    v12Room.replace("-", "+"),
    v12Room.replace("_", "/"),
  ]) {
    assert.throws(
      () => parseConfigText(withRooms([invalid])),
      /matrix\.allowed_rooms must be an exact Matrix room ID/u,
    );
  }
  const serverlessUser = `@${v12Room.slice(1)}`;
  assert.throws(
    () => parseConfigText(valid.replace("@bridge:example.test", serverlessUser)),
    /matrix\.user_id must be an exact Matrix user ID/u,
  );
  assert.throws(
    () => parseConfigText(valid.replace("@alice:example.test", serverlessUser)),
    /matrix\.allowed_senders must be an exact Matrix user ID/u,
  );
});

void test("rejects TOML dates where the configuration schema requires scalar values", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  const invalidSources = [
    valid.replace(`state_dir = ${tomlString("/tmp/matrix-acp-config-state/state")}`, "state_dir = 2024-01-01"),
    valid.replace('homeserver = "https://matrix.example.test"', "homeserver = 2024-01-01"),
    valid.replace('allowed_rooms = ["!room:example.test"]', "allowed_rooms = [2024-01-01]"),
    valid.replace('encryption = "disabled"', "encryption = 2024-01-01"),
    `${valid}\n\n[limits]\nmax_input_bytes = 2024-01-01\n`,
  ];

  for (const source of invalidSources) {
    await expectConfigurationError(() => parseConfigText(source));
  }
});

void test("accepts safe homeserver URLs and rejects unsafe URL forms", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  const invalidUrls = [
    "http://matrix.example.test",
    "https://user:password@matrix.example.test",
    "https://matrix.example.test?access_token=secret",
    "https://matrix.example.test/#fragment",
    String.raw`https://matrix.example.test\evil`,
    "not a URL",
  ];

  for (const homeserver of invalidUrls) {
    await expectConfigurationError(() =>
      parseConfigText(
        valid.replace('homeserver = "https://matrix.example.test"', `homeserver = ${tomlString(homeserver)}`),
      ),
    );
  }
});

void test("enforces positive integer, minimum byte, and Node timer bounds", async () => {
  const valid = `${validConfigText("/tmp/matrix-acp-config-state")}\n\n[limits]\n`;
  const invalidValues = [
    "max_input_bytes = 0",
    "max_input_bytes = 2147483648",
    "max_input_bytes = 1.5",
    "max_output_bytes = 19",
    "max_matrix_message_bytes = 63",
    "max_activity_events_per_message = 0",
    "max_activity_events_per_message = -1",
    "max_activity_events_per_message = 1.5",
    "max_turn_seconds = 2147484",
    "shutdown_grace_seconds = 2147484",
    "startup_timeout_seconds = 2147484",
    "initial_sync_timeline_limit = 0",
    "initial_sync_timeline_limit = -1",
    "initial_sync_timeline_limit = 1.5",
    "initial_sync_timeline_limit = 2147483648",
    "max_catchup_age_seconds = 0",
    "max_catchup_age_seconds = 2147484",
    "max_catchup_events_per_room = 0",
    "max_catchup_age_seconds = -1",
    "max_catchup_events_per_room = -1",
    "max_catchup_age_seconds = 1.5",
    "max_catchup_events_per_room = 1.5",
    "max_catchup_age_seconds = 9007199254740992",
    "max_catchup_events_per_room = 9007199254740992",
    "max_catchup_events_per_room = 2147483648",
  ];

  for (const value of invalidValues) {
    await expectConfigurationError(() => parseConfigText(`${valid}${value}\n`));
  }

  const maxTimerSource = `${valid}max_turn_seconds = 2147483\nshutdown_grace_seconds = 2147483\nstartup_timeout_seconds = 2147483\nmax_catchup_age_seconds = 2147483\n`;
  assert.equal(parseConfigText(maxTimerSource).limits.maxTurnSeconds, 2_147_483);
  assert.equal(parseConfigText(maxTimerSource).limits.maxCatchupAgeSeconds, 2_147_483);
  assert.equal(parseConfigText(`${valid}max_activity_events_per_message = 1\n`).limits.maxActivityEventsPerMessage, 1);
});

void test("creates a private state directory and resolves existing ACP cwd once", async () => {
  await withTemporaryRoot(async (root) => {
    const stateDir = join(root, "nested", "state");
    const tokenFile = join(root, "access-token");
    await writeToken(tokenFile, "matrix-token\n");

    const config = await validateConfiguration(parseConfigText(validConfigText(root, { stateDir, tokenFile })));
    assert.equal(config.stateDir, stateDir);
    assert.equal(config.acp.cwd, root);
    assert.equal(config.matrix.accessTokenFile, tokenFile);

    assert.equal((await lstat(stateDir)).mode & 0o7777, 0o700);
    assert.equal((await lstat(tokenFile)).mode & 0o7777, 0o400);
    if (typeof process.getuid === "function") {
      assert.equal((await lstat(stateDir)).uid, process.getuid());
      assert.equal((await lstat(tokenFile)).uid, process.getuid());
    }
  });
});

void test("rejects insecure state, token, and path-component configurations", async () => {
  await withTemporaryRoot(async (root) => {
    const stateDir = join(root, "state");
    const tokenFile = join(root, "access-token");
    await mkdir(stateDir, { mode: 0o700 });
    await writeToken(tokenFile, "matrix-token\n");

    await chmod(stateDir, 0o750);
    await expectConfigurationError(() =>
      validateConfiguration(parseConfigText(validConfigText(root, { stateDir, tokenFile }))),
    );
    await chmod(stateDir, 0o700);

    await chmod(tokenFile, 0o640);
    await expectConfigurationError(() =>
      validateConfiguration(parseConfigText(validConfigText(root, { stateDir, tokenFile }))),
    );
    await chmod(tokenFile, 0o400);

    const symlinkParent = join(root, "token-link-parent");
    const realParent = join(root, "real-token-parent");
    await mkdir(realParent, { mode: 0o700 });
    await writeToken(join(realParent, "token"), "matrix-token\n");
    await symlink(realParent, symlinkParent);
    await expectConfigurationError(() =>
      validateConfiguration(
        parseConfigText(
          validConfigText(root, {
            stateDir,
            tokenFile: join(symlinkParent, "token"),
          }),
        ),
      ),
    );

    const realState = join(root, "real-state");
    const stateLink = join(root, "state-link");
    await mkdir(realState, { mode: 0o700 });
    await symlink(realState, stateLink);
    await expectConfigurationError(() =>
      validateConfiguration(parseConfigText(validConfigText(root, { stateDir: stateLink, tokenFile }))),
    );
  });
});

void test("requires an existing regular private access-token file", async () => {
  await withTemporaryRoot(async (root) => {
    const stateDir = join(root, "state");
    const tokenFile = join(root, "access-token");
    await mkdir(stateDir, { mode: 0o700 });

    await expectConfigurationError(() => readAccessTokenFile(tokenFile));
    await writeFile(tokenFile, "matrix-token\n");
    await chmod(tokenFile, 0o400);
    assert.equal(await readAccessTokenFile(tokenFile), "matrix-token");

    await rm(tokenFile);
    await mkdir(tokenFile, { mode: 0o700 });
    await expectConfigurationError(() => readAccessTokenFile(tokenFile));
  });
});

void test("accepts only one nonempty token with an optional final LF and redacts failures", async () => {
  await withTemporaryRoot(async (root) => {
    const tokenFile = join(root, "access-token");
    const invalidContents: Array<string | Uint8Array> = [
      "",
      "\n",
      "token\n\n",
      "token with spaces",
      "token\t",
      "token\r\n",
      new Uint8Array([0xff, 0xfe]),
    ];

    for (const [index, content] of invalidContents.entries()) {
      await writeToken(tokenFile, content);
      const error = await expectConfigurationError(() => readAccessTokenFile(tokenFile));
      assert.match(error.message, /Matrix access token file|token/iu, `unexpected error for case ${index}`);
    }

    await writeToken(tokenFile, "very-secret-token ");
    const redacted = await expectConfigurationError(() => readAccessTokenFile(tokenFile));
    assert.doesNotMatch(redacted.message, /very-secret-token/u);

    await expectConfigurationError(() =>
      loadConfigurationText(validConfigText(root, { stateDir: join(root, "state"), tokenFile })),
    );
    const releasedAfterFailure = await acquireStateLock(join(root, "state"));
    await releasedAfterFailure.release();

    await writeToken(tokenFile, "token-without-newline");
    assert.equal(await readAccessTokenFile(tokenFile), "token-without-newline");
    await writeToken(tokenFile, "token-with-final-newline\n");
    assert.equal(await readAccessTokenFile(tokenFile), "token-with-final-newline");
  });
});

void test("creates 0600 state files and exposes reusable lock release", async () => {
  await withTemporaryRoot(async (root) => {
    const stateDir = join(root, "state");
    const first = await acquireStateLock(stateDir);
    try {
      const stateFile = await openPrivateStateFile(stateDir, "session.json");
      try {
        assert.equal((await lstat(join(stateDir, "session.json"))).mode & 0o7777, 0o600);
        await stateFile.writeFile("private");
      } finally {
        await stateFile.close();
      }

      await expectConfigurationError(() => acquireStateLock(stateDir));

      const independent = await acquireStateLock(join(root, "other-state"));
      await independent.release();
    } finally {
      await first.release();
    }

    assert.equal(first.released, true);
    await expectConfigurationError(() => openPrivateStateFile(stateDir, "session.json"));
    const second = await acquireStateLock(stateDir);
    await second.release();
  });
});

void test("reuses an unlocked stale lock file and redacts lock failures", async () => {
  await withTemporaryRoot(async (root) => {
    const stateDir = join(root, "state");
    const tokenFile = join(root, "access-token");
    await writeToken(tokenFile, "super-secret-token\n");

    const first = await acquireStateLock(stateDir);
    await first.release();
    assert.equal((await lstat(join(stateDir, ".lock"))).isFile(), true);

    const second = await acquireStateLock(stateDir);
    try {
      const error = await expectConfigurationError(() =>
        loadConfigurationText(validConfigText(root, { stateDir, tokenFile })),
      );
      assert.doesNotMatch(error.message, /super-secret-token/u);
    } finally {
      await second.release();
    }

    const stale = await readFile(join(stateDir, ".lock"));
    assert.equal(stale.length, 0);
  });
});

void test("discovery defaults on and accepts only a boolean", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  const source = (value: string) => valid.replace("[matrix]", `[matrix]\nadvertise = ${value}`);
  assert.equal(parseConfigText(valid).matrix.advertise, true);
  assert.equal(parseConfigText(source("false")).matrix.advertise, false);
  await expectConfigurationError(() => parseConfigText(source('"false"')));
});

void test("response mode defaults to room and accepts only explicit room or thread", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  for (const mode of ["room", "thread"] as const) {
    const source = valid.replace("[matrix]", `[matrix]\nresponse_mode = "${mode}"`);
    assert.equal(parseConfigText(source).matrix.responseMode, mode);
  }
  for (const value of ['"unknown"', '"THREAD"', '""', "1", "true", "[]", "2026-09-30"]) {
    await expectConfigurationError(() =>
      parseConfigText(valid.replace("[matrix]", `[matrix]\nresponse_mode = ${value}`)),
    );
  }
  const parsed = parseConfigText(valid);
  await expectConfigurationError(() =>
    validateConfiguration({
      ...parsed,
      matrix: { ...parsed.matrix, responseMode: "invalid" as "room" },
    }),
  );
});

void test("default message delivery defaults to prompt and accepts explicit prompt or steer", () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  for (const responseMode of ["room", "thread"] as const) {
    const source = valid.replace("[matrix]", `[matrix]\nresponse_mode = "${responseMode}"`);
    for (const delivery of [undefined, "prompt", "steer"] as const) {
      const configured =
        delivery === undefined
          ? source
          : source.replace("[matrix]", `[matrix]\ndefault_message_delivery = "${delivery}"`);
      assert.equal(parseConfigText(configured).matrix.defaultMessageDelivery, delivery ?? "prompt");
    }
  }
});

void test("rejects invalid default message delivery values and types without exposing their contents", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  for (const value of [
    '"unknown-secret-value"',
    '"PROMPT"',
    '"STEER"',
    '" prompt"',
    '"steer "',
    '""',
    "0",
    "1.5",
    "true",
    "false",
    "[]",
    '["prompt"]',
    '{ delivery = "steer" }',
    "2026-10-01",
    "inf",
    "nan",
  ]) {
    const error = await expectConfigurationError(() =>
      parseConfigText(valid.replace("[matrix]", `[matrix]\ndefault_message_delivery = ${value}`)),
    );
    assert.equal(error.message, 'matrix.default_message_delivery must be either "prompt" or "steer"');
  }
});

void test("validates default message delivery on normalized configuration before filesystem access", async () => {
  const parsed = parseConfigText(validConfigText("/tmp/matrix-acp-config-state"));
  for (const value of [undefined, null, true, 1, [], {}, "", "invalid", "STEER"]) {
    const error = await expectConfigurationError(() =>
      validateConfiguration({
        ...parsed,
        matrix: { ...parsed.matrix, defaultMessageDelivery: value as MessageDelivery },
      }),
    );
    assert.equal(error.message, 'matrix.default_message_delivery must be either "prompt" or "steer"');
  }
});

void test("preserves both default message delivery values through filesystem normalization", async () => {
  await withTemporaryRoot(async (root) => {
    const tokenFile = join(root, "access-token");
    await writeToken(tokenFile, "matrix-token\n");
    for (const delivery of ["prompt", "steer"] as const) {
      const source = validConfigText(root).replace("[matrix]", `[matrix]\ndefault_message_delivery = "${delivery}"`);
      const config = await validateConfiguration(parseConfigText(source));
      assert.equal(config.matrix.defaultMessageDelivery, delivery);
    }
  });
});

void test("conversation queue defaults to 16 in both response modes", () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  for (const mode of ["room", "thread"] as const) {
    const source = valid.replace("[matrix]", `[matrix]\nresponse_mode = "${mode}"`);
    assert.equal(parseConfigText(source).limits.maxQueuedTurnsPerConversation, 16);
  }
});

void test("new and legacy queue keys map to one conversation limit with identical integer bounds", async () => {
  const valid = `${validConfigText("/tmp/matrix-acp-config-state")}\n[limits]\n`;
  for (const key of ["max_queued_turns_per_conversation", "max_queued_turns_per_room"]) {
    for (const mode of ["room", "thread"] as const) {
      const source = valid.replace("[matrix]", `[matrix]\nresponse_mode = "${mode}"`);
      const parsed = parseConfigText(`${source}${key} = 3\n`);
      assert.deepEqual(parsed.limits, { ...DEFAULT_LIMITS, maxQueuedTurnsPerConversation: 3 });
    }
    for (const value of [
      "0",
      "-1",
      "1.5",
      '"16"',
      "true",
      "[]",
      "2026-09-30",
      "inf",
      "nan",
      "2147483648",
      "9007199254740992",
    ]) {
      await expectConfigurationError(() => parseConfigText(`${valid}${key} = ${value}\n`));
    }
    for (const value of [1, 2_147_483_647]) {
      assert.equal(parseConfigText(`${valid}${key} = ${value}\n`).limits.maxQueuedTurnsPerConversation, value);
    }
  }
  const parsed = parseConfigText(valid);
  await expectConfigurationError(() =>
    validateConfiguration({
      ...parsed,
      limits: { ...parsed.limits, maxQueuedTurnsPerConversation: 0 },
    }),
  );
});

void test("rejects explicit new and legacy queue keys together even when values match", async () => {
  const valid = `${validConfigText("/tmp/matrix-acp-config-state")}\n[limits]\n`;
  for (const legacyValue of [3, 16]) {
    for (const keys of [
      [`max_queued_turns_per_conversation = 3`, `max_queued_turns_per_room = ${legacyValue}`],
      [`max_queued_turns_per_room = ${legacyValue}`, `max_queued_turns_per_conversation = 3`],
    ]) {
      const error = await expectConfigurationError(() => parseConfigText(`${valid}${keys.join("\n")}\n`));
      assert.match(error.message, /limits\.max_queued_turns_per_conversation/u);
      assert.match(error.message, /limits\.max_queued_turns_per_room/u);
      assert.match(error.message, /cannot both be set/u);
    }
  }
});

void test("rejects the removed thread queue key", async () => {
  const valid = `${validConfigText("/tmp/matrix-acp-config-state")}\n[limits]\n`;
  const error = await expectConfigurationError(() => parseConfigText(`${valid}max_queued_turns_per_thread = 16\n`));
  assert.equal(error.message, "Unknown configuration key");
});

void test("validates matrix text flush defaults, inclusive bounds and timer ordering", async () => {
  const valid = validConfigText("/tmp/matrix-acp-config-state");
  const defaults = parseConfigText(valid).matrix;
  assert.equal(defaults.agentTextFlushBytes, 2048);
  assert.equal(defaults.agentTextQuietMs, 750);
  assert.equal(defaults.agentTextMaxIntervalMs, 2000);
  for (const [key, property, minimum, maximum] of [
    ["agent_text_flush_bytes", "agentTextFlushBytes", 256, 16_384],
    ["agent_text_quiet_ms", "agentTextQuietMs", 100, 5000],
    ["agent_text_max_interval_ms", "agentTextMaxIntervalMs", 250, 10_000],
  ] as const) {
    for (const value of [minimum, maximum]) {
      const source = valid
        .replace("[matrix]", `[matrix]\nagent_text_quiet_ms = 100\n${key} = ${value}`)
        .replace("agent_text_quiet_ms = 100\nagent_text_quiet_ms", "agent_text_quiet_ms");
      const adjusted =
        key === "agent_text_quiet_ms"
          ? source.replace("[matrix]", "[matrix]\nagent_text_max_interval_ms = 10000")
          : source;
      assert.equal(parseConfigText(adjusted).matrix[property], value);
    }
    for (const value of [
      String(minimum - 1),
      String(maximum + 1),
      "1.5",
      '"secret-value"',
      "true",
      "[]",
      "nan",
      "inf",
    ]) {
      const error = await expectConfigurationError(() =>
        parseConfigText(valid.replace("[matrix]", `[matrix]\n${key} = ${value}`)),
      );
      assert.match(error.message, new RegExp(`matrix.${key}`, "u"));
      assert.doesNotMatch(error.message, /secret-value/u);
    }
    for (const value of [undefined, minimum - 1, maximum + 1, 1.5, Number.NaN]) {
      await expectConfigurationError(() =>
        validateConfiguration({
          ...parseConfigText(valid),
          matrix: { ...defaults, [property]: value },
        }),
      );
    }
  }
  const error = await expectConfigurationError(() =>
    parseConfigText(valid.replace("[matrix]", "[matrix]\nagent_text_quiet_ms = 751\nagent_text_max_interval_ms = 750")),
  );
  assert.match(error.message, /must not exceed/u);
});
