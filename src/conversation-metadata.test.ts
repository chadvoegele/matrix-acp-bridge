import assert from "node:assert/strict";
import test from "node:test";
import {
  isStoredSnapshot,
  createRejectedSnapshot,
  reserveSessionBytes,
  ConversationMetadata,
  type ConversationMetadataSnapshot,
} from "./conversation-metadata.js";
import { matrixHtmlContent, matrixHtmlEditContentBytes } from "./matrix-message-content.js";

void test("each field falls back independently and only changed snapshots consume revisions", async () => {
  const saved: ConversationMetadataSnapshot[] = [];
  const save = async (snapshot: ConversationMetadataSnapshot) => {
    saved.push(snapshot);
  };
  const metadata = new ConversationMetadata(undefined, save);
  await metadata.startTurn(" \n  Original  \n details");
  assert.equal(metadata.current?.title, "Original");
  assert.equal(metadata.current?.summary, "Prompt: Original  \n details");
  metadata.updateTitle(" ");
  metadata.updateAnswer("Public answer");
  metadata.updateTitle("");
  await metadata.finishTurn();
  await metadata.finishTurn();
  assert.deepEqual(
    saved.map((s) => s.revision),
    [1, 2, 3],
  );
  assert.equal(metadata.current?.summary, "Answer: Public answer");
  const restored = new ConversationMetadata(metadata.current, save);
  await restored.startTurn("follow-up");
  assert.equal(restored.current?.title, "Original");
  restored.updateAnswer("😀".repeat(200));
  await restored.finishTurn();
  restored.updateTitle("✨".repeat(100));
  assert.equal(restored.current?.revision, 7);
  assert.equal(restored.current?.summary, "Answer: " + "😀".repeat(172));
  assert.equal(restored.current?.title, "✨".repeat(80));
  const rejected = createRejectedSnapshot(" \n ", "Too large");
  assert.equal(rejected.title, "Untitled conversation");
  assert.ok(Object.isFrozen(rejected));
  assert.ok(Object.isFrozen(restored.current));
  assert.ok(isStoredSnapshot(restored.current));
  for (const invalid of [
    { status: "rejected" },
    { revision: -1 },
    { summary: " " },
    { title: "x".repeat(81) },
    { private: true },
  ]) {
    assert.equal(isStoredSnapshot({ ...restored.current, ...invalid }), false);
  }
});

void test("escaped metadata fits the reserved edit and is present only once", async () => {
  const routing = { threadRootEventId: "$root" };
  for (const limit of [1600, 32_768]) {
    const budget = reserveSessionBytes(routing, limit);
    const metadata = new ConversationMetadata(undefined, async () => {}, budget);
    await metadata.startTurn("Root");
    metadata.updateTitle("😀".repeat(80));
    metadata.updateAnswer("\u0001".repeat(180));
    const snapshot = metadata.current!;
    assert.ok(isStoredSnapshot(snapshot));
    const message = { ...routing, body: "Prose", formattedBody: "<p>Prose</p>" };
    const enriched = { ...message, snapshot };
    assert.ok(matrixHtmlEditContentBytes(enriched) - matrixHtmlEditContentBytes(message) <= budget);
    const field = "me.voegele.acp.session";
    const edit = matrixHtmlContent(enriched, "$original");
    assert.equal(edit[field], undefined);
    assert.deepEqual(edit["m.new_content"], matrixHtmlContent(enriched));
    assert.deepEqual(matrixHtmlContent(enriched)[field], snapshot);
  }
});
