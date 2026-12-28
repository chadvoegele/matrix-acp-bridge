import assert from "node:assert/strict";
import { test } from "node:test";

import { matrixHtmlEditContentBytes } from "./matrix-message-content.js";
import { normalizeAcpUpdateNotification } from "./acp-activity-update.js";
import { codemodeAcpNotifications } from "./test-fixtures/codemode-acp.js";
import type { AcpToolCallUpdate } from "./acp-client.js";
import { ACTIVITY_RESULT_DETAIL_BYTES, AcpToolModel } from "./acp-activity.js";
import { renderActivityCard, renderAcpActivity } from "./acp-activity-rendering.js";

function tool(overrides: Partial<AcpToolCallUpdate> = {}): AcpToolCallUpdate {
  return {
    sessionId: "session",
    kind: "tool_call",
    toolCallId: "call",
    title: "read",
    toolKind: "read",
    status: "pending",
    ...overrides,
  };
}

function update(overrides: Partial<AcpToolCallUpdate> = {}): AcpToolCallUpdate {
  return {
    sessionId: "session",
    kind: "tool_call_update",
    toolCallId: "call",
    ...overrides,
  };
}

function firstTool(model: AcpToolModel) {
  const event = model.events[0];
  assert.ok(event && event.type === "tool");
  return event;
}

void test("thought rendering preserves markers, spacing and heading normalization", () => {
  const rendered = renderAcpActivity({
    type: "thought",
    text: "**First heading**\n\n**Second <heading>**",
    cut: false,
  });
  assert.equal(rendered.body, "💭 First heading\n\n💭 Second <heading>");
  assert.equal(rendered.formattedBody, "<p>💭 First heading</p>\n<p>💭 Second &lt;heading&gt;</p>");
});

void test("mcpScript shows bounded source like an Execute command alongside its result", () => {
  const model = new AcpToolModel();
  const source = "const tag = '<sample>';\nreturn { answer: 5 };";
  model.accept(tool({ title: "mcpScript", toolKind: "other", rawInput: { code: source } }));
  const pending = renderAcpActivity(firstTool(model));
  assert.match(pending.body, /MCP Script\(const tag = '<sample>'; return \{ answer: 5 \};\)/);
  assert.match(pending.body, /Script:\nconst tag = '<sample>';\nreturn \{ answer: 5 \};/);
  assert.match(pending.formattedBody, /<details><summary>.*MCP Script\(/);
  assert.match(pending.formattedBody, /<pre><code>const tag = &#39;&lt;sample&gt;&#39;;&#10;return/);
  model.accept(update({ status: "in_progress" }));
  assert.match(renderAcpActivity(firstTool(model)).formattedBody, /#000000.*MCP Script\(/);
  model.accept(
    update({
      status: "completed",
      content: [{ type: "content", text: '{"answer":5}' }],
    }),
  );
  const completed = renderAcpActivity(firstTool(model));
  assert.match(completed.formattedBody, /<pre><code>const tag = &#39;&lt;sample&gt;&#39;;&#10;return/);
  assert.match(
    completed.formattedBody,
    /<\/details>\n<blockquote><pre><code>\{&quot;answer&quot;:5\}<\/code><\/pre><\/blockquote>$/,
  );
  assert.match(completed.body, /Script:\nconst tag = '<sample>';\nreturn \{ answer: 5 \};\n\{"answer":5\}/);

  const long = new AcpToolModel();
  long.accept(
    tool({
      title: "mcpScript",
      toolKind: "other",
      rawInput: { code: "return 'x';\n".repeat(1000) },
    }),
  );
  const bounded = renderAcpActivity(firstTool(long), 4096);
  assert.match(bounded.body, /MCP Script\(.*\(truncated\)/);
  assert.ok(Buffer.byteLength(bounded.formattedBody, "utf8") <= 4096);
});

void test("multiline tool results indent the entire result outside escaped code", () => {
  const model = new AcpToolModel();
  model.accept(tool({ rawInput: { path: "/tmp/example" } }));
  model.accept(
    update({
      status: "completed",
      content: [{ type: "content", text: "<&\nsecond" }],
    }),
  );
  const short = renderAcpActivity(firstTool(model));
  assert.match(
    short.formattedBody,
    /Read\(\/tmp\/example\).*<\/p>\n<blockquote><pre><code>&lt;&amp;&#10;second<\/code><\/pre><\/blockquote>$/s,
  );
  assert.equal(short.body, "[completed] 🔧 Read(/tmp/example)\n<&\nsecond");
  assert.doesNotMatch(short.formattedBody, /Result · completed|→/);

  model.accept(
    update({
      content: [{ type: "content", text: "<&\nsecond\nthird\nfourth" }],
    }),
  );
  const long = renderAcpActivity(firstTool(model));
  assert.match(
    long.formattedBody,
    /<\/p>\n<blockquote><pre><code>&lt;&amp;&#10;second&#10;third&#10;fourth<\/code><\/pre><\/blockquote>$/,
  );
  assert.equal(long.body, "[completed] 🔧 Read(/tmp/example)\n<&\nsecond\nthird\nfourth");
  assert.doesNotMatch(long.formattedBody, /Result · completed|→/);
});

void test("mcpScript keeps source disclosure separate from an indented result", () => {
  const model = new AcpToolModel();
  model.accept(
    tool({
      title: "mcpScript",
      toolKind: "other",
      rawInput: { code: "return '<source>';" },
    }),
  );
  model.accept(
    update({
      status: "completed",
      content: [{ type: "content", text: "<result>\n2\n3\n4" }],
    }),
  );
  const rendered = renderAcpActivity(firstTool(model));
  assert.match(
    rendered.formattedBody,
    /<details><summary>.*MCP Script\(return &#39;&lt;source&gt;&#39;;\).*<\/summary><pre><code>return &#39;&lt;source&gt;&#39;;<\/code><\/pre><\/details>\n<blockquote><pre><code>&lt;result&gt;&#10;2&#10;3&#10;4<\/code><\/pre><\/blockquote>$/s,
  );
  assert.equal(
    rendered.body,
    "[completed] 🔧 MCP Script(return '<source>';)\nScript:\nreturn '<source>';\n<result>\n2\n3\n4",
  );
  const budgeted = renderAcpActivity(firstTool(model), 512);
  assert.ok(Buffer.byteLength(budgeted.formattedBody, "utf8") <= 512);
  assert.match(budgeted.formattedBody, /<blockquote><pre><code>/);
  assert.match(budgeted.body, /Script:\nreturn '<source>';\n<result>/);
});

void test("read status progresses with one rail, content takes priority over rawOutput", () => {
  const model = new AcpToolModel();
  model.accept(tool({ rawInput: { path: "/tmp/a" } }));
  const event = firstTool(model);
  assert.match(renderAcpActivity(event).formattedBody, /#808080.*Read\(\/tmp\/a\)/);
  model.accept(update({ status: "in_progress" }));
  assert.match(renderAcpActivity(event).formattedBody, /#000000.*Read\(\/tmp\/a\)/);
  model.accept(
    update({
      status: "completed",
      content: [{ type: "content", text: "alpha\nbeta\n" }],
      rawOutput: { content: [{ type: "text", text: "DUPLICATE" }] },
    }),
  );
  const rendered = renderAcpActivity(event);
  assert.match(rendered.formattedBody, /#008000.*Read\(\/tmp\/a\)/);
  assert.match(rendered.formattedBody, /<pre><code>alpha&#10;beta&#10;<\/code><\/pre>/);
  assert.doesNotMatch(rendered.body, /DUPLICATE/);
  assert.equal((rendered.formattedBody.match(/┃/g) ?? []).length, 1);
  assert.match(rendered.body, /^\[completed\]/);
  model.accept(
    update({
      status: "failed",
      content: [{ type: "content", text: "Permission denied" }],
    }),
  );
  assert.match(renderAcpActivity(event).formattedBody, /#C00000.*Permission denied/s);
});

void test("write and edit show returned full-file text with colored absolute line gutters", () => {
  const write = new AcpToolModel();
  write.accept(
    tool({
      title: "write",
      toolKind: "edit",
      rawInput: { path: "/tmp/a", content: "ignored" },
    }),
  );
  write.accept(
    update({
      status: "completed",
      content: [
        {
          type: "diff",
          path: "/tmp/a",
          oldText: null,
          newText: "alpha\nbeta\n",
        },
      ],
    }),
  );
  const renderedWrite = renderAcpActivity(firstTool(write));
  assert.match(renderedWrite.body, /Write\(\/tmp\/a\).*\+1 alpha\n\+2 beta/s);
  assert.doesNotMatch(renderedWrite.body, /ignored/);
  assert.match(renderedWrite.formattedBody, /#008000">\+<\/span><span data-mx-color="#000000">1 <\/span>/);

  const edit = new AcpToolModel();
  edit.accept(
    tool({
      title: "edit",
      toolKind: "edit",
      rawInput: { path: "/tmp/a", edits: [{ oldText: "7", newText: "11" }] },
    }),
  );
  edit.accept(
    update({
      status: "in_progress",
      locations: [{ path: "/tmp/a", line: 99 }],
    }),
  );
  edit.accept(
    update({
      status: "completed",
      content: [
        {
          type: "diff",
          path: "/tmp/a",
          oldText: "2\n3\n5\n7\n",
          newText: "2\n3\n5\n11\n",
        },
      ],
    }),
  );
  const renderedEdit = renderAcpActivity(firstTool(edit));
  assert.match(renderedEdit.body, /-1 2\n-2 3\n-3 5\n-4 7\n\n\+1 2\n\+2 3\n\+3 5\n\+4 11\n$/);
  assert.doesNotMatch(renderedEdit.formattedBody, /<details>/);
  assert.match(renderedEdit.formattedBody, /#C00000">7<\/span>/);
  assert.match(renderedEdit.formattedBody, /#008000">11<\/span>/);
  assert.doesNotMatch(renderedEdit.body, /99|@@/);
  assert.match(renderedEdit.formattedBody, /#C00000">-<\/span>/);
});

void test("MCP search and named calls use ACP input rather than inventing a tool from result text", () => {
  const search = new AcpToolModel();
  search.accept(
    tool({
      title: "mcp",
      toolKind: "other",
      rawInput: { search: "example tools" },
    }),
  );
  search.accept(
    update({
      status: "completed",
      content: [{ type: "content", text: "example (36 tools):\n- example_store" }],
    }),
  );
  const renderedSearch = renderAcpActivity(firstTool(search));
  assert.match(renderedSearch.body, /MCP\(search\)/);
  assert.doesNotMatch(renderedSearch.body, /MCP\(example_store\)/);

  const invocation = new AcpToolModel();
  invocation.accept(
    tool({
      title: "mcp",
      toolKind: "other",
      rawInput: {
        call: {
          server: "example",
          tool: "example_recall",
          arguments: { query: "private" },
        },
      },
    }),
  );
  const renderedCall = renderAcpActivity(firstTool(invocation));
  assert.match(renderedCall.body, /MCP\(example_recall\)/);
  assert.doesNotMatch(renderedCall.body, /private/);
  assert.match(renderedCall.formattedBody, /MCP\(example_recall\)/);

  const description = new AcpToolModel();
  description.accept(
    tool({
      title: "mcp",
      toolKind: "other",
      rawInput: { describe: "example_recall" },
    }),
  );
  assert.match(renderAcpActivity(firstTool(description)).body, /MCP\(example_recall\)/);

  const server = new AcpToolModel();
  server.accept(
    tool({
      title: "mcp__example",
      toolKind: "other",
      rawInput: { tool: "list", args: {} },
    }),
  );
  assert.match(renderAcpActivity(firstTool(server)).body, /MCP\(example\/list\)/);

  const unknown = new AcpToolModel();
  unknown.accept(
    tool({
      title: "mcp",
      toolKind: "other",
      rawInput: { call: { arguments: { query: "private" } } },
    }),
  );
  assert.match(renderAcpActivity(firstTool(unknown)).body, /🔧 MCP$/);
});

void test("terminal output streams a bounded recent tail and keeps status", () => {
  const model = new AcpToolModel();
  model.accept(
    tool({
      title: "cat -- file",
      toolKind: "execute",
      content: [{ type: "terminal", terminalId: "term" }],
    }),
  );
  const event = firstTool(model);
  model.accept(update({ status: "in_progress", terminalOutput: { data: "alpha\n" } }));
  assert.match(renderAcpActivity(event).body, /\[running\].*alpha/s);
  model.accept(update({ terminalOutput: { data: "beta\n" } }));
  model.accept(update({ status: "completed", terminalExit: { exitCode: 0 } }));
  assert.match(renderAcpActivity(event).body, /alpha\nbeta\n/);
  assert.deepEqual(event.call.content, [{ type: "content", content: { type: "text", text: "alpha\nbeta\n" } }]);
  assert.equal(model.events.length, 1);
  model.accept(update({ status: "failed" }));
  assert.match(renderAcpActivity(event).formattedBody, /#C00000/);
});

void test("long command and output have separate clickable summaries, exact caps, and escaped fallback", () => {
  const model = new AcpToolModel();
  model.accept(tool({ title: `echo ${"<&😀".repeat(600)}`, toolKind: "execute" }));
  model.accept(
    update({
      terminalOutput: {
        data: "&<script>\u001B[31m" + "x".repeat(9000) + "TAIL",
      },
    }),
  );
  const rendered = renderAcpActivity(firstTool(model));
  assert.equal((rendered.formattedBody.match(/<details>/g) ?? []).length, 2);
  assert.match(rendered.formattedBody, /<summary>.*Execute\(echo/s);
  assert.match(rendered.formattedBody, /&amp;&lt;script&gt;/);
  assert.doesNotMatch(rendered.formattedBody, /<script>/);
  assert.equal(rendered.formattedBody.includes("\u001B"), false);
  assert.match(rendered.body, /TAIL \(truncated\)$/);
  assert.match(rendered.formattedBody, /TAIL<\/code><\/pre>/);
  const block = firstTool(model).call.content?.[0];
  assert.ok(block?.type === "content");
  assert.ok(Buffer.byteLength(block.content.text) <= ACTIVITY_RESULT_DETAIL_BYTES);

  const exact = new AcpToolModel();
  exact.accept(tool({ rawInput: { path: "file" } }));
  exact.accept(update({ content: [{ type: "content", text: "a".repeat(256) }] }));
  assert.doesNotMatch(renderAcpActivity(firstTool(exact)).formattedBody, /<details>/);
  exact.accept(update({ content: [{ type: "content", text: "a".repeat(257) }] }));
  assert.match(renderAcpActivity(firstTool(exact)).formattedBody, /<details><summary><code>/);
  assert.doesNotMatch(renderAcpActivity(firstTool(exact)).body, /truncated/);
  exact.accept(update({ content: [{ type: "content", text: "a".repeat(8193) }] }));
  assert.match(renderAcpActivity(firstTool(exact)).body, /\(truncated\)$/);
});

void test("short multiline results need no disclosure", () => {
  const read = new AcpToolModel();
  read.accept(tool());
  read.accept(update({ content: [{ type: "content", text: "one\ntwo\nthree\nfour" }] }));
  const renderedRead = renderAcpActivity(firstTool(read));
  assert.match(renderedRead.body, /one\ntwo\nthree\nfour$/);
  assert.doesNotMatch(renderedRead.formattedBody, /<details>/);

  const terminal = new AcpToolModel();
  terminal.accept(tool({ title: "run", toolKind: "execute" }));
  terminal.accept(update({ terminalOutput: { data: "one\ntwo\nthree\nfour\nfive\n" } }));
  const renderedTerminal = renderAcpActivity(firstTool(terminal));
  assert.match(renderedTerminal.body, /one\ntwo\nthree\nfour\nfive\n$/);
  assert.doesNotMatch(renderedTerminal.formattedBody, /<details>/);
});

void test("result previews use a byte cap and retain the newest terminal bytes", () => {
  const text = `${"😀\n".repeat(60)}LATEST\n`;
  const read = new AcpToolModel();
  read.accept(tool());
  read.accept(update({ content: [{ type: "content", text }] }));
  const readPreview = renderAcpActivity(firstTool(read)).body.split("\n").slice(1).join("\n");
  assert.equal(readPreview, "😀\n".repeat(51));
  assert.equal(Buffer.byteLength(readPreview, "utf8"), 255);

  const terminal = new AcpToolModel();
  terminal.accept(tool({ title: "run", toolKind: "execute" }));
  terminal.accept(update({ terminalOutput: { data: text } }));
  const rendered = renderAcpActivity(firstTool(terminal));
  const terminalPreview = rendered.body.split("\n").slice(1).join("\n");
  assert.ok(Buffer.byteLength(terminalPreview, "utf8") <= 256);
  assert.match(terminalPreview, /LATEST\n$/);
  assert.doesNotMatch(terminalPreview, /�/);
  assert.match(rendered.formattedBody, /<details><summary><code>/);
});

void test("unknown shapes and malformed updates keep a safe readable fallback", () => {
  const model = new AcpToolModel();
  assert.equal(model.accept(update({ toolCallId: "missing", status: "completed" })), undefined);
  model.accept(
    tool({
      title: "<bad & title>",
      toolKind: "other",
      rawInput: { path: "ignored" },
    }),
  );
  const rendered = renderAcpActivity(firstTool(model));
  assert.match(rendered.body, /Tool\(<bad & title>\)/);
  assert.match(rendered.formattedBody, /Tool\(&lt;bad &amp; title&gt;\)/);
  assert.doesNotMatch(rendered.formattedBody, /rawInput|ignored/);
  model.accept(update({ rawOutput: { content: [{ type: "text", text: "<fallback>" }] } }));
  assert.match(renderAcpActivity(firstTool(model)).formattedBody, /&lt;fallback&gt;/);
});

void test("Unicode command cutoffs and UTF-8 output boundaries are exact", () => {
  const model = new AcpToolModel();
  model.accept(tool({ title: "😀".repeat(40), toolKind: "execute" }));
  const event = firstTool(model);
  assert.doesNotMatch(renderAcpActivity(event).formattedBody, /<details>/);
  model.accept(update({ title: "😀".repeat(41) }));
  const titlePreview = renderAcpActivity(event);
  assert.match(titlePreview.formattedBody, /<details><summary>/);
  assert.doesNotMatch(titlePreview.body, /truncated|�/);
  assert.match(titlePreview.body, /Execute\(😀+…\)/u);
  const commandPreview = /Execute\((.*?)\)/u.exec(titlePreview.body)![1]!;
  assert.ok(Buffer.byteLength(commandPreview, "utf8") <= 160);
  model.accept(update({ title: "😀".repeat(512) }));
  assert.doesNotMatch(renderAcpActivity(event).body, /truncated/);
  model.accept(update({ title: "😀".repeat(513) }));
  assert.match(renderAcpActivity(event).body, /truncated/);

  const read = new AcpToolModel();
  read.accept(tool());
  read.accept(update({ content: [{ type: "content", text: `${"a".repeat(255)}😀` }] }));
  const rendered = renderAcpActivity(firstTool(read));
  assert.match(rendered.formattedBody, /<details><summary><code>/);
  assert.doesNotMatch(rendered.body, /�/);
  assert.match(rendered.formattedBody, /😀<\/code><\/pre>/);
});

void test("streamed short lines and a large first chunk remain bounded", () => {
  const model = new AcpToolModel();
  model.accept(tool({ title: "run", toolKind: "execute" }));
  const event = firstTool(model);
  model.accept(update({ terminalOutput: { data: "x\n".repeat(50_000) } }));
  const block = event.call.content?.[0];
  assert.ok(block?.type === "content");
  assert.equal(block.content.text, `${"x\n".repeat(3071)}\n\n${"x\n".repeat(1024)}`);
  model.accept(update({ terminalOutput: { data: "LATEST\n" } }));
  assert.match(renderAcpActivity(event).body, /LATEST\n \(truncated\)$/);
  assert.ok(renderAcpActivity(event).formattedBody.length < 35_000);
});

void test("terminal head and tail fit together without clipping the final bytes", () => {
  const model = new AcpToolModel();
  model.accept(tool({ title: "run", toolKind: "execute" }));
  model.accept(
    update({
      terminalOutput: {
        data: `FIRST_OUTPUT${"x".repeat(12_000)}LAST_OUTPUT`,
        originalBytes: 12_023,
      },
    }),
  );
  const event = firstTool(model);
  const rendered = renderAcpActivity(event);
  assert.ok(event.call._meta?.["me.voegele.acp"].truncated);
  assert.match(rendered.formattedBody, /FIRST_OUTPUT/);
  assert.match(rendered.formattedBody, /LAST_OUTPUT<\/code><\/pre>/);
});

void test("pathological short diff lines fit the HTML message limit by shrinking detail first", () => {
  const model = new AcpToolModel();
  model.accept(
    tool({
      title: "write",
      toolKind: "edit",
      rawInput: { path: "file", content: "" },
    }),
  );
  model.accept(
    update({
      status: "completed",
      content: [
        {
          type: "diff",
          path: "file",
          oldText: null,
          newText: "x\n".repeat(20_000),
        },
      ],
    }),
  );
  const rendered = renderAcpActivity(firstTool(model));
  assert.ok(Buffer.byteLength(rendered.formattedBody, "utf8") <= 32_768);
  assert.match(rendered.formattedBody, /<summary>.*\(truncated\)/s);
  const tiny = renderAcpActivity(firstTool(model), 2048);
  assert.ok(Buffer.byteLength(tiny.formattedBody, "utf8") <= 2048);
  assert.match(tiny.body, /truncated/);
});

void test("captured codemode source survives running, completed, failed and result-only updates", () => {
  const model = new AcpToolModel();
  for (const notification of codemodeAcpNotifications) {
    const normalized = normalizeAcpUpdateNotification(notification);
    assert.ok(normalized?.kind === "tool_call" || normalized?.kind === "tool_call_update");
    model.accept(normalized);
    const rendered = renderAcpActivity(firstTool(model));
    assert.match(rendered.body, /Codemode\(const tag = '<sample>'; return/);
    assert.match(rendered.body, /Script:\nconst tag = '<sample>';\nreturn/);
    assert.match(rendered.formattedBody, /<details><summary>.*Codemode\(/);
    assert.match(rendered.formattedBody, /<pre><code>const tag = &#39;&lt;sample&gt;&#39;;&#10;return/);
    assert.doesNotMatch(rendered.formattedBody, /<sample>/);
  }
  const id = codemodeAcpNotifications[0].update.toolCallId;
  model.accept(
    update({ toolCallId: id, status: "failed", rawInput: {}, content: [{ type: "content", text: "<error>" }] }),
  );
  const failed = renderAcpActivity(firstTool(model));
  assert.match(failed.body, /^\[failed\].*Codemode/);
  assert.match(failed.body, /Script:\nconst tag = '<sample>';\nreturn.*\n<error>$/);
  assert.match(failed.formattedBody, /#C00000.*Codemode/);
  assert.match(failed.formattedBody, /<\/details>\n<blockquote><pre><code>&lt;error&gt;<\/code><\/pre><\/blockquote>$/);
  model.accept(update({ toolCallId: id, content: [{ type: "content", text: "late result" }] }));
  assert.match(renderAcpActivity(firstTool(model)).body, /Script:\n.*\nreturn.*\nlate result$/);
});

void test("codemode bounds Unicode source, marks truncation and fits Matrix edit envelopes", () => {
  const model = new AcpToolModel();
  const normalized = normalizeAcpUpdateNotification({
    ...codemodeAcpNotifications[0],
    update: { ...codemodeAcpNotifications[0].update, rawInput: { code: "const tag = '<😀>';\n".repeat(10_000) } },
  });
  assert.ok(normalized?.kind === "tool_call");
  model.accept(normalized);
  assert.ok(Buffer.byteLength(firstTool(model).script!.text, "utf8") <= ACTIVITY_RESULT_DETAIL_BYTES);
  assert.equal(firstTool(model).script!.cut, true);
  for (const maxMessageBytes of [1024, 4096, 32_768]) {
    const rendered = renderActivityCard(
      { events: model.events, collapsed: false },
      maxMessageBytes,
      matrixHtmlEditContentBytes,
      false,
    );
    assert.match(rendered.body, /truncated/);
    assert.doesNotMatch(rendered.body, /�/);
    assert.ok(matrixHtmlEditContentBytes(rendered) <= maxMessageBytes);
  }
});

void test("only exact script tool names with string code enable source disclosure", () => {
  for (const title of ["read", "other", "Codemode", "mcp__codemode", "codemode(extra)"]) {
    const model = new AcpToolModel();
    model.accept(tool({ title, toolKind: "other", rawInput: { code: "private source" } }));
    assert.equal(firstTool(model).script, undefined);
    assert.doesNotMatch(renderAcpActivity(firstTool(model)).body, /private source|Script:/);
  }
  for (const rawInput of ["return 5;", { code: 5 }, { script: "return 5;" }, {}]) {
    const model = new AcpToolModel();
    model.accept(tool({ title: "codemode", toolKind: "other", rawInput }));
    assert.equal(firstTool(model).script, undefined);
  }
});
