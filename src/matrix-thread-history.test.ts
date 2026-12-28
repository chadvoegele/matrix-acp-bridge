import assert from "node:assert/strict";
import test from "node:test";
import type { IEvent, MatrixEvent } from "matrix-js-sdk";
import { Feature, ServerSupport } from "matrix-js-sdk/lib/feature.js";
import { matrixHtmlContent } from "./matrix-message-content.js";
import { MatrixThreadHistory, type ThreadHistoryClient } from "./matrix-thread-history.js";
import { FakeClock } from "./test-support/fake-clock.js";

const room = "!room:example.org";
const userId = "@bridge:example.org";
const root = "$root";
const snapshot = { version: 1, status: "idle", revision: 5, title: "Title", summary: "Answer: last" } as const;

function reply(id: string, revision = 5, target?: string, threadRootEventId = root): IEvent {
  return {
    event_id: id,
    sender: userId,
    room_id: room,
    type: "m.room.message",
    origin_server_ts: 1,
    unsigned: {},
    content: matrixHtmlContent(
      { threadRootEventId, body: "last", formattedBody: "last", snapshot: { ...snapshot, revision } },
      target,
    ),
  };
}

function clientFor(chunk: IEvent[]): ThreadHistoryClient {
  return {
    canSupport: new Map([[Feature.RelationsRecursion, ServerSupport.Stable]]),
    fetchRelations: async () => ({ chunk }),
    fetchRoomEvent: async () => assert.fail("unexpected target lookup"),
    decryptEventIfNeeded: async () => assert.fail("unexpected decryption"),
  };
}

function history(clock = new FakeClock(), encryption: "disabled" | "required" = "disabled") {
  return new MatrixThreadHistory({ userId, encryption }, clock);
}

void test("selects the highest valid revision, including an edit to an older reply, not a bundle or fallback", async () => {
  const latest = reply("$latest", 4);
  latest.unsigned["m.relations"] = { "m.replace": reply("$bundle", 20, "$latest") };
  const edit = reply("$edit", 5, "$older");
  edit.content["me.voegele.acp.session"] = { ...snapshot, revision: 21 };
  const page = [reply("$user", 100), latest, edit, reply("$older", 2), reply("$stale", 1, "$older")];
  page[0]!.sender = "@other:example.org";
  assert.deepEqual(await history().recover(clientFor(page), room, root), snapshot);
  assert.deepEqual(await history().recover(clientFor(page.reverse()), room, root), snapshot);
});

void test("only looks up distinct missing targets that can improve the best verified revision, highest first", async () => {
  const page = [reply("$old", 3, "$1"), reply("$equal", 5, "$2"), reply("$rootEdit", 10, root), reply("$good")];
  assert.deepEqual(await history().recover(clientFor(page), room, root), snapshot);
  const client = clientFor([
    ...page,
    reply("$next", 6, "$3"),
    reply("$newer", 7, "$4"),
    reply("$bad", 8, "$5"),
    reply("$badAgain", 9, "$5"),
  ]);
  const reads: string[] = [];
  client.fetchRoomEvent = async (_, id) => {
    reads.push(id);
    return id === "$5" ? { ...reply(id), sender: "@other:example.org" } : reply(id);
  };
  assert.deepEqual(await history().recover(client, room, root), { ...snapshot, revision: 7 });
  assert.deepEqual(reads, ["$5", "$4"]);
});

void test("rejects untrusted senders, room or root mismatches, redactions, state, malformed and rejected sessions", async () => {
  const bad = reply("$bad", 50);
  const good = reply("$good");
  const invalid = [
    { ...bad, sender: "@other:example.org" },
    { ...bad, room_id: "!other:example.org" },
    { ...bad, unsigned: { redacted_because: good } },
    { ...bad, state_key: "" },
    { ...bad, type: "m.room.encrypted" },
    { ...bad, event_id: "invalid" },
    reply("$wrong", 50, undefined, "$elsewhere"),
    ...[{ revision: 1.5 }, { status: "rejected" }, { extra: "private" }, { summary: "" }, { version: 2 }].map(
      (patch) => ({
        ...bad,
        content: { ...bad.content, "me.voegele.acp.session": { ...snapshot, revision: 50, ...patch } },
      }),
    ),
  ];
  for (const item of invalid) {
    assert.deepEqual(await history().recover(clientFor([item, good]), room, root), snapshot);
  }
});

void test("edits require a matching bridge original and a correctly routed replacement", async () => {
  const edit = reply("$edit", 30, "$original");
  const original = reply("$original", 3);
  const good = reply("$good");
  const stranger = "@other:example.org";
  for (const pair of [
    [edit, { ...original, sender: stranger }],
    [{ ...edit, sender: stranger }, original],
    [edit, { ...original, room_id: "!other:example.org" }],
    [edit, { ...original, unsigned: { redacted_because: good } }],
    [edit, reply("$original", 2, undefined, "$elsewhere")],
    [edit, reply("$original", 2, "$good")],
    [reply("$edit", 30, "$original", "$elsewhere"), original],
    [{ ...edit, content: { ...edit.content, "m.new_content": {} } }, original],
  ]) {
    assert.deepEqual(await history().recover(clientFor([...pair, good]), room, root), snapshot);
  }
});

void test("required encryption reads detached decrypted originals and edits; missing keys never fall back to stale data", async () => {
  const clear = [reply("$edit", 5, "$original"), reply("$original", 1)];
  const encrypted = clear.map((event) => ({
    ...event,
    type: "m.room.encrypted",
    content: { "m.relates_to": event.content["m.relates_to"]!, ciphertext: "opaque" },
  }));
  const client = clientFor([reply("$plaintext", 200), ...encrypted]);
  const reader = history(new FakeClock(), "required");
  const decrypted: string[] = [];
  client.decryptEventIfNeeded = async (event) => {
    const source = clear.find((item) => item.event_id === event.getId())!;
    decrypted.push(source.event_id);
    const { "m.relates_to": _relation, ...content } = source.content;
    await event.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: { type: source.type, content } }),
    } as unknown as Parameters<MatrixEvent["attemptDecryption"]>[0]);
  };
  assert.deepEqual(await reader.recover(client, room, root), snapshot);
  assert.deepEqual(decrypted, ["$edit", "$original"]);
  const decrypt = client.decryptEventIfNeeded;
  client.decryptEventIfNeeded = async (event) => {
    if (event.getId() !== "$edit") await decrypt(event);
  };
  await assert.rejects(reader.recover(client, room, root), /key unavailable/u);
});

void test("bounds the page and target reads; incomplete history never starts a new sequence", async () => {
  const reader = history();
  const client = clientFor([]);
  assert.equal(await reader.recover(client, room, root), undefined);
  client.fetchRelations = async () => ({ chunk: [], next_batch: "older" });
  await assert.rejects(reader.recover(client, room, root), /incomplete/u);
  const edits = [reply("$a", 30, "$1"), reply("$b", 29, "$2"), reply("$c", 28, "$3"), reply("$stale")];
  client.fetchRelations = async () => ({ chunk: edits });
  const targets: string[] = [];
  client.fetchRoomEvent = async (_, id) => {
    targets.push(id);
    return { ...reply(id), sender: "@other:example.org" };
  };
  await assert.rejects(reader.recover(client, room, root), /limit/u);
  assert.deepEqual(targets, ["$1", "$2"]);
  client.fetchRoomEvent = async () => reply("$wrong-id");
  await assert.rejects(reader.recover(client, room, root), /target/u);
  client.fetchRoomEvent = async () => {
    throw new Error("unavailable");
  };
  await assert.rejects(reader.recover(client, room, root), /unavailable/u);
  client.canSupport.set(Feature.RelationsRecursion, ServerSupport.Unsupported);
  await assert.rejects(reader.recover(client, room, root), /unavailable/u);
});

void test("timeout returns promptly but holds capacity until stalled SDK calls settle, without late reads", async () => {
  const clock = new FakeClock();
  const reader = history(clock);
  const client = clientFor([]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  client.fetchRelations = async () => {
    calls++;
    await gate;
    return { chunk: [reply("$edit", 2, "$target")] };
  };
  const requests = Array.from({ length: 4 }, () => reader.recover(client, room, root));
  await assert.rejects(reader.recover(client, room, root), /busy/u);
  clock.advanceBy(1500);
  for (const request of requests) await assert.rejects(request, /timed out/u);
  await assert.rejects(reader.recover(client, room, root), /busy/u);
  assert.equal(calls, 4);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(await reader.recover(clientFor([reply("$later")]), room, root), snapshot);
  assert.equal(clock.pendingTimerCount, 0);
});
