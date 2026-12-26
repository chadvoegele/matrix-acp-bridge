import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { AcpToolModel } from "./acp-activity.js";
import { normalizeAcpUpdateNotification } from "./acp-activity-update.js";
import { renderActivityCard } from "./acp-activity-rendering.js";
import { activitySnapshot } from "./activity-snapshot.js";
import { matrixHtmlContent, matrixHtmlEditContentBytes, type MatrixHtmlBody } from "./matrix-message-content.js";

const routing = { threadRootEventId: "$root" };

function measure(body: MatrixHtmlBody) {
  return matrixHtmlEditContentBytes({ ...body, ...routing });
}

const start = { sessionId: "s", kind: "tool_call", toolCallId: "read", title: "File", toolKind: "read" } as const;
const patch = { ...start, kind: "tool_call_update" } as const;

void test("full snapshots project only display fields and validate against SDK 1.3.0 SessionUpdate", () => {
  const sdk = "node_modules/@agentclientprotocol/sdk/";
  assert.equal((JSON.parse(readFileSync(`${sdk}package.json`, "utf8")) as { version: string }).version, "1.3.0");
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema(JSON.parse(readFileSync(`${sdk}schema/schema.json`, "utf8")) as object, "acp");
  const validate = ajv.getSchema("acp#/$defs/SessionUpdate")!;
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
    terminalOutput: { data: "😀".repeat(3000) + "end" },
  });
  const card = { events: model.events, collapsed: true };
  const rendered = renderActivityCard(card, 32_768, measure);
  const activity = rendered.activity!;
  assert.deepEqual(activity, renderActivityCard({ ...card, collapsed: false }, 32_768, measure).activity);
  assert.equal(activity.protocolVersion, 1);
  assert.equal(activity.updates.length, 3);
  for (const update of activity.updates) {
    assert.equal(update.sessionUpdate, "tool_call");
    assert.ok(validate(update), ajv.errorsText(validate.errors));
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

void test("omit the entire extension for mixed, duplicate, unsupported and incomplete cards", () => {
  const model = new AcpToolModel();
  const first = model.accept(start)!;
  assert.equal(activitySnapshot([]), undefined);
  assert.equal(activitySnapshot([first, first]), undefined);
  assert.equal(activitySnapshot([first, { type: "thought", text: "private", cut: false }]), undefined);
  const second = model.accept({ ...start, toolCallId: "second", status: "unknown" })!;
  assert.equal(activitySnapshot(model.events), undefined);
  model.accept({
    ...patch,
    toolCallId: "second",
    status: "pending",
    content: [{ type: "diff", path: "file", newText: "new" }],
  });
  assert.equal(activitySnapshot(model.events), undefined);
  const unsupported = normalizeAcpUpdateNotification({
    sessionId: "s",
    update: { sessionUpdate: "tool_call_update", toolCallId: "second", content: [{ type: "image" }] },
  });
  assert.ok(unsupported?.kind === "tool_call_update");
  model.accept(unsupported);
  assert.equal(activitySnapshot(model.events), undefined);
  model.accept({ ...patch, toolCallId: "second", content: [], locations: [] });
  assert.equal(activitySnapshot([first, second])?.updates.length, 2);
});

void test("bounded edits retain tool identity, flag clipped details and omit oversized identities", () => {
  const model = new AcpToolModel();
  model.accept({ ...start, content: [{ type: "content", text: "<&😀".repeat(2000) }] });
  const card = { events: model.events, collapsed: true };
  const rendered = renderActivityCard(card, 4096, measure);
  assert.ok(measure(rendered) <= 4096);
  assert.equal(rendered.activity?.updates[0]?.toolCallId, "read");
  assert.ok(rendered.activity.updates[0]._meta);
  assert.match(rendered.formattedBody, /truncated/);
  model.accept({ ...start, toolCallId: "x".repeat(5000) });
  const fallback = renderActivityCard(card, 4096, measure);
  assert.equal(fallback.activity, undefined);
  assert.match(fallback.body, /Read/);
  assert.ok(measure(fallback) <= 4096);
});
