import assert from "node:assert/strict";
import test from "node:test";
import { isStoredSnapshot, rejectedSnapshot, ThreadSnapshots, type SessionSnapshot } from "./session-snapshot.js";
import { matrixHtmlContent, matrixHtmlEditContentBytes, reservedSessionBytes } from "./matrix-message-content.js";

void test("each field falls back independently and only changed snapshots consume revisions", async () => {
  const saved: SessionSnapshot[] = [];
  const save = async (snapshot: SessionSnapshot) => {
    saved.push(snapshot);
  };
  const thread = new ThreadSnapshots(undefined, save);
  await thread.start(" \n  Original  \n details");
  assert.equal(thread.current?.title, "Original");
  thread.metadata(" ", "Summary only");
  thread.answer("not a replacement");
  thread.metadata("", " ");
  await thread.finish();
  await thread.finish();
  assert.deepEqual(
    saved.map((s) => s.revision),
    [1, 2, 3],
  );
  assert.equal(thread.current?.summary, "Summary only");
  const restored = new ThreadSnapshots(thread.current, save);
  await restored.start("follow-up");
  assert.equal(restored.current?.title, "Original");
  restored.answer("😀".repeat(200));
  await restored.finish();
  restored.metadata("✨".repeat(100));
  assert.equal(restored.current?.revision, 7);
  assert.equal(restored.current?.summary, "Answer: " + "😀".repeat(172));
  assert.equal(restored.current?.title, "✨".repeat(80));
  assert.equal(rejectedSnapshot(" \n ", "Too large").title, "Untitled conversation");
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
    const budget = reservedSessionBytes(routing, limit);
    const thread = new ThreadSnapshots(undefined, async () => {}, budget);
    await thread.start("Root");
    thread.metadata("😀".repeat(80), "\u0001".repeat(180));
    const snapshot = thread.current!;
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
