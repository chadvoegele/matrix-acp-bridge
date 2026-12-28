import assert from "node:assert/strict";
import test from "node:test";
import {
  isSessionSnapshot,
  createRejectedSnapshot,
  reserveSessionBytes,
  ConversationMetadata,
} from "./conversation-metadata.js";
import { matrixHtmlContent, matrixHtmlEditContentBytes } from "./matrix-message-content.js";

void test("each field falls back independently and only changed snapshots consume revisions", () => {
  const revisions: number[] = [];
  const metadata = new ConversationMetadata();
  metadata.onChange(() => revisions.push(metadata.current!.revision));
  metadata.startTurn(" \n  Original  \n details");
  assert.equal(metadata.current?.title, "Original");
  assert.equal(metadata.current?.summary, "Prompt: Original  \n details");
  metadata.updateTitle(" ");
  metadata.updateAnswer("Public answer");
  metadata.updateTitle("");
  metadata.finishTurn();
  metadata.finishTurn();
  assert.deepEqual(revisions, [1, 2, 3]);
  assert.equal(metadata.current?.summary, "Answer: Public answer");
  const restored = new ConversationMetadata();
  restored.startTurn("follow-up", metadata.current);
  assert.equal(restored.current?.title, "Original");
  restored.updateAnswer("😀".repeat(200));
  restored.finishTurn();
  restored.updateTitle("✨".repeat(100));
  assert.equal(restored.current?.revision, 7);
  assert.equal(restored.current?.summary, "Answer: " + "😀".repeat(172));
  assert.equal(restored.current?.title, "✨".repeat(80));
  const rejected = createRejectedSnapshot(" \n ", "Too large");
  assert.equal(rejected.title, "Untitled conversation");
  assert.ok(Object.isFrozen(rejected));
  assert.ok(Object.isFrozen(restored.current));
  assert.ok(isSessionSnapshot(restored.current));
  for (const invalid of [
    { status: "rejected" },
    { revision: -1 },
    { summary: " " },
    { title: "x".repeat(81) },
    { private: true },
  ]) {
    assert.equal(isSessionSnapshot({ ...restored.current, ...invalid }), false);
  }
});

void test("a recovered active revision advances even without a title change and never wraps", () => {
  const metadata = new ConversationMetadata();
  const previous = {
    version: 1,
    status: "active",
    title: "Original",
    summary: "Answer: last",
    revision: Number.MAX_SAFE_INTEGER - 1,
  } as const;
  metadata.startTurn("follow-up", previous);
  assert.deepEqual(metadata.current, { ...previous, revision: Number.MAX_SAFE_INTEGER });
  metadata.finishTurn("new");
  assert.equal(metadata.current, undefined);
  metadata.startTurn("retry", { ...previous, revision: Number.MAX_SAFE_INTEGER });
  assert.equal(metadata.current, undefined);
});

void test("escaped metadata fits the reserved edit and is present only once", () => {
  const routing = { threadRootEventId: "$root" };
  for (const limit of [1600, 32_768]) {
    const budget = reserveSessionBytes(routing, limit);
    const metadata = new ConversationMetadata(budget);
    metadata.startTurn("Root");
    metadata.updateTitle("😀".repeat(80));
    metadata.updateAnswer("\u0001".repeat(180));
    const snapshot = metadata.current!;
    assert.ok(isSessionSnapshot(snapshot));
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
