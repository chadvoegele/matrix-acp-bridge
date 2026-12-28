import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { z } from "zod";
import { AcpToolModel } from "./acp-activity.js";
import { normalizeAcpUpdateNotification } from "./acp-activity-update.js";
import { renderActivityCard, renderActivitySnapshot } from "./acp-activity-rendering.js";
import { createActivitySnapshot, type ActivitySnapshot } from "./activity-snapshot.js";
import { matrixHtmlContent, matrixHtmlEditContentBytes, type MatrixHtmlBody } from "./matrix-message-content.js";

const schema = createRequire(import.meta.url)("@agentclientprotocol/sdk/schema/schema.json") as {
  $defs: Record<string, z.core.JSONSchema.JSONSchema>;
};
const sessionUpdate = z.fromJSONSchema({ $defs: schema.$defs, $ref: "#/$defs/SessionUpdate" });

const routing = { threadRootEventId: "$root" };

function measure(body: MatrixHtmlBody) {
  return matrixHtmlEditContentBytes({ ...body, ...routing });
}

function checkPublishedCard(rendered: MatrixHtmlBody, collapsed: boolean, limit: number) {
  for (const target of [undefined, "$card"]) {
    const wire = matrixHtmlContent({ ...rendered, ...routing }, target);
    const json = JSON.stringify(wire);
    assert.ok(Buffer.byteLength(json) <= limit);
    assert.doesNotMatch(json, /private|rawInput|rawOutput|terminalId|�/);
    const content = JSON.parse(json) as Record<string, unknown>;
    const replacement = (target ? content["m.new_content"] : content) as Record<string, unknown>;
    const activity = replacement["me.voegele.acp.activity"] as ActivitySnapshot;
    for (const call of activity.updates) sessionUpdate.parse(call);
    const replay = renderActivitySnapshot(activity, collapsed);
    assert.equal(replay.body, replacement.body);
    assert.equal(replay.formattedBody, replacement.formatted_body);
  }
}

const start = { sessionId: "s", kind: "tool_call", toolCallId: "read", title: "File", toolKind: "read" } as const;
const patch = { ...start, kind: "tool_call_update" } as const;

void test("SDK SessionUpdate rejects invalid tool status", () => {
  const call = { sessionUpdate: "tool_call", toolCallId: "read", title: "File", kind: "read" };
  sessionUpdate.parse({ ...call, status: "pending" });
  assert.throws(() => sessionUpdate.parse({ ...call, status: "unknown" }), z.ZodError);
});

void test("full snapshots project only display fields and validate against SDK SessionUpdate", () => {
  const model = new AcpToolModel();
  const normalized = normalizeAcpUpdateNotification({
    sessionId: "s",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "read",
      title: "File",
      kind: "read",
      rawInput: { path: "private-path" },
      rawOutput: { content: [{ text: "private-output" }] },
      _meta: { extra: "private-meta" },
      locations: [{ path: "src/a", line: 3, _meta: { extra: "private-location" } }, { path: "src/b" }],
      content: [{ type: "content", content: { type: "text", text: "hello", annotations: { extra: "private-text" } } }],
    },
  });
  assert.ok(normalized?.kind === "tool_call");
  model.accept(normalized);
  model.accept({ sessionId: "s", kind: "tool_call_update", toolCallId: "read", status: "completed" });
  model.accept({
    ...start,
    toolCallId: "diff",
    toolKind: "edit",
    content: [{ type: "diff", path: "file", oldText: null, newText: "æ" }],
  });
  model.accept({
    ...start,
    toolCallId: "run",
    toolKind: "execute",
    content: [{ type: "terminal", terminalId: "private-id" }],
    terminalOutput: { data: "😀".repeat(3000) },
  });
  model.accept({ sessionId: "s", kind: "tool_call_update", toolCallId: "run", terminalOutput: { data: "end" } });
  const card = { events: model.events, collapsed: true };
  const rendered = renderActivityCard(card, 32_768, measure);
  const activity = rendered.activity!;
  const expanded = renderActivityCard({ ...card, collapsed: false }, 32_768, measure);
  assert.deepEqual(activity, expanded.activity);
  checkPublishedCard(rendered, true, 32_768);
  checkPublishedCard(expanded, false, 32_768);
  assert.equal(activity.protocolVersion, 1);
  assert.equal(activity.updates.length, 3);
  for (const update of activity.updates) {
    assert.equal(update.sessionUpdate, "tool_call");
    sessionUpdate.parse(update);
  }
  assert.deepEqual(activity.updates[0], {
    sessionUpdate: "tool_call",
    toolCallId: "read",
    title: "File",
    kind: "read",
    status: "completed",
    locations: [{ path: "src/a", line: 3 }, { path: "src/b" }],
    content: [{ type: "content", content: { type: "text", text: "hello" } }],
  });
  assert.deepEqual(activity.updates[1]?.content, [{ type: "diff", path: "file", oldText: null, newText: "æ" }]);
  assert.deepEqual(activity.updates[2]?._meta, { "me.voegele.acp": { truncated: true } });
  assert.match(JSON.stringify(activity), /end/);
  assert.doesNotMatch(JSON.stringify(activity), /private|rawInput|rawOutput|terminalId|�|collapsed/);
  assert.match(rendered.body, /truncated/);
  const original = matrixHtmlContent({ ...rendered, ...routing });
  const edit = matrixHtmlContent({ ...rendered, ...routing }, "$card");
  assert.deepEqual(original["me.voegele.acp.activity"], activity);
  assert.deepEqual(edit["m.new_content"], original);
  assert.ok(!("me.voegele.acp.activity" in edit));
  assert.ok(!("me.voegele.acp.activity" in matrixHtmlContent(rendered)));
});

void test("explicit clears replace arrays without changing earlier snapshots or exposing room details", () => {
  const model = new AcpToolModel();
  model.accept({
    ...start,
    locations: [{ path: "public" }],
    content: [{ type: "content", text: "result" }],
    rawInput: { path: "private" },
    rawOutput: { content: [{ text: "private" }] },
  });
  const card = { events: model.events, collapsed: false };
  const before = renderActivityCard(card, 4096, measure);
  model.accept({ sessionId: "s", kind: "tool_call_update", toolCallId: "read", content: [], locations: [] });
  const after = renderActivityCard(card, 4096, measure);
  assert.match(before.body, /public.*result/s);
  assert.doesNotMatch(after.body, /public|result/);
  assert.deepEqual(after.activity?.updates[0]?.content, []);
  assert.deepEqual(after.activity?.updates[0]?.locations, []);
  checkPublishedCard(before, false, 4096);
  checkPublishedCard(after, false, 4096);
});

void test("omit the entire extension for mixed, duplicate, invalid and incomplete cards", () => {
  const model = new AcpToolModel();
  const first = model.accept(start)!;
  assert.equal(createActivitySnapshot([]), undefined);
  assert.equal(createActivitySnapshot([first, first]), undefined);
  assert.equal(createActivitySnapshot([first, { type: "thought", text: "private", cut: false }]), undefined);
  const second = model.accept({ ...start, toolCallId: "second", status: "unknown" })!;
  assert.equal(createActivitySnapshot(model.events), undefined);
  model.accept({
    ...patch,
    toolCallId: "second",
    status: "pending",
    content: [{ type: "diff", path: "file", newText: "new" }],
  });
  assert.equal(createActivitySnapshot(model.events), undefined);
  model.accept({ ...patch, toolCallId: "second", content: [], locations: [] });
  assert.equal(createActivitySnapshot([first, second])?.updates.length, 2);
});

function text(value: string) {
  return { type: "content", content: { type: "text", text: value } };
}

void test("unsupported blocks truncate only their call until replacement, including on edits", () => {
  const model = new AcpToolModel();
  model.accept(start);
  model.accept({ ...start, toolCallId: "sibling" });
  const image = { type: "content", content: { type: "image", data: "private-image", mimeType: "image/png" } };
  const edit = (fields: object) => {
    const update = normalizeAcpUpdateNotification({
      sessionId: "s",
      update: { sessionUpdate: "tool_call_update", toolCallId: "read", ...fields },
    });
    assert.ok(update?.kind === "tool_call_update");
    model.accept(update);
    const rendered = renderActivityCard({ events: model.events, collapsed: false }, 8192, measure);
    const wire = matrixHtmlContent({ ...rendered, ...routing }, "$card");
    assert.doesNotMatch(JSON.stringify(wire), /private-image/);
    const calls = rendered.activity!.updates;
    assert.deepEqual(
      calls.map((call) => call.toolCallId),
      ["read", "sibling"],
    );
    assert.equal(calls[1]?._meta, undefined);
    for (const call of calls) sessionUpdate.parse(call);
    return rendered;
  };
  const mixed = edit({ content: [text("first"), image, text("last")] });
  assert.deepEqual(mixed.activity?.updates[0]?.content, [text("first"), text("last")]);
  assert.match(mixed.body, /first.*last/s);
  const only = edit({ content: [image] });
  const running = edit({ status: "in_progress" });
  assert.equal(running.activity?.updates[0]?.title, "File");
  assert.equal(running.activity?.updates[0]?.status, "in_progress");
  assert.equal(running.activity?.updates[0]?.content?.length ?? 0, 0);
  for (const card of [mixed, only, running]) {
    assert.deepEqual(card.activity?.updates[0]?._meta, { "me.voegele.acp": { truncated: true } });
    assert.equal(card.body.match(/truncated/g)?.length, 1);
    assert.equal(card.formattedBody.match(/truncated/g)?.length, 1);
  }
  const replaced = edit({ content: [text("complete")] });
  assert.doesNotMatch(JSON.stringify(replaced), /truncated/);
});

void test("location truncation survives content changes and clears independently of private data", () => {
  const model = new AcpToolModel();
  model.accept(start);
  const applyPatch = (fields: object) => {
    const update = normalizeAcpUpdateNotification({
      sessionId: "s",
      update: { sessionUpdate: "tool_call_update", toolCallId: "read", ...fields },
    });
    assert.ok(update?.kind === "tool_call_update");
    model.accept(update);
    const card = renderActivityCard({ events: model.events, collapsed: false }, 8192, measure);
    checkPublishedCard(card, false, 8192);
    return card.activity!.updates[0]!;
  };
  const locations = Array.from({ length: 33 }, () => ({ path: "file" }));
  assert.equal(applyPatch({ locations }).locations?.length, 32);
  assert.ok(applyPatch({ content: [text("result")] })._meta);
  assert.equal(applyPatch({ locations: [] })._meta, undefined);
  assert.equal(applyPatch({ rawInput: Array.from({ length: 33 }, () => "private") })._meta, undefined);
});

void test("bounded edits retain tool identity, flag clipped details and omit oversized identities", () => {
  const model = new AcpToolModel();
  model.accept({ ...start, content: [{ type: "content", text: "<&😀".repeat(2000) }] });
  const card = { events: model.events, collapsed: true };
  const rendered = renderActivityCard(card, 4096, measure);
  assert.ok(measure(rendered) <= 4096);
  checkPublishedCard(rendered, true, 4096);
  assert.equal(rendered.activity?.updates[0]?.toolCallId, "read");
  assert.ok(rendered.activity.updates[0]._meta);
  assert.match(rendered.formattedBody, /truncated/);
  model.accept({ ...start, toolCallId: "x".repeat(5000) });
  const fallback = renderActivityCard(card, 4096, measure);
  assert.equal(fallback.activity, undefined);
  assert.match(fallback.body, /Read/);
  assert.ok(measure(fallback) <= 4096);
});
