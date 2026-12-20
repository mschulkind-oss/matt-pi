// Architecture and invariants: docs/reference/scroll-stability.md
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveSdkPackage } from "../helpers/pi-sdk-resolver.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

// Resolve @earendil-works/pi-tui and @earendil-works/pi-coding-agent to the repository's
// worktree sources so this test exercises the actual fork source code under test.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-tui") {
      return {
        url: pathToFileURL(join(REPO_ROOT, "forks/pi/packages/tui/src/index.ts")).href,
        shortCircuit: true,
      };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return {
        url: pathToFileURL(join(REPO_ROOT, "forks/pi/packages/coding-agent/src/index.ts")).href,
        shortCircuit: true,
      };
    }
    if (specifier === "ignore") {
      const pkgDir = resolveSdkPackage("ignore");
      if (pkgDir) {
        return { url: pathToFileURL(join(pkgDir, "index.js")).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

await import("./perf-resolver.mjs");
import assert from "node:assert/strict";
import { test } from "node:test";

const { createHeadlessTuiSession } = await import("./headless-driver.mjs");

const { Markdown, strayOutputCapture, Text } = await import("@earendil-works/pi-tui");
const { getScrollViewBox } = await import("../../forks/pi/packages/tui/src/layout.ts");
const { BranchSummaryMessageComponent, CompactionSummaryMessageComponent, getMarkdownTheme } = await import(
  "@earendil-works/pi-coding-agent"
);
const { SubagentFleetStatus } = await import("../../forks/pi-subagents/src/tui/fleet-status.ts");

function getVisibleViewportLines(session) {
  const layout = Reflect.get(session.renderer, "currentLayout");
  const scrollView = session.transcriptScrollView;
  assert.ok(layout, "currentLayout must exist after render");
  assert.ok(scrollView, "transcriptScrollView must exist");
  const box = getScrollViewBox(layout, scrollView);
  assert.ok(box, "scrollView LayoutBox must exist");
  const source = box.scrollContentLines;
  assert.ok(source, "scrollContentLines must exist");
  const start = scrollView.scrollTop;
  const height = scrollView.viewportHeight;
  const lines = [];
  for (let row = 0; row < height; row++) {
    const idx = start + row;
    const line = typeof source.getLine === "function" ? source.getLine(idx) : source[idx];
    lines.push(line ?? "");
  }
  return lines;
}

function assertScrollbackClean(terminal, label) {
  const output = terminal.chunks.join("");
  assert.equal(output.includes("\x1b[3J"), false, `${label}: emitted forbidden \\x1b[3J scrollback wipe`);
  terminal.chunks.length = 0;
}

function assertAnchorPreserved(session, anchorLines, label, allowHeightChange = false) {
  const scrollView = session.transcriptScrollView;
  assert.equal(scrollView.isFollowingEnd, false, `${label}: isFollowingEnd must remain false`);
  assertScrollbackClean(session.terminal, label);

  const currentLines = getVisibleViewportLines(session);
  if (!allowHeightChange) {
    assert.equal(
      currentLines.length,
      anchorLines.length,
      `${label}: viewportHeight changed unexpectedly (${currentLines.length} vs ${anchorLines.length})`,
    );
  }
  const compareCount = Math.min(anchorLines.length, currentLines.length);
  assert.ok(compareCount > 0, `${label}: viewport must have at least 1 visible line`);
  for (let i = 0; i < compareCount; i++) {
    assert.equal(
      currentLines[i],
      anchorLines[i],
      `${label}: line drift at viewport row ${i} (scrollTop=${scrollView.scrollTop})`,
    );
  }
}

function makeAssistantMessage(text, stopReason = "stop") {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "perf-fake",
    model: "perf-fake-model",
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

test("Scenario 5: Scroll-Stability Chaos Matrix across all 12 mutation categories", async () => {
  const session = await createHeadlessTuiSession({ columns: 120, rows: 40, tuiMode: "fullscreen" });
  try {
    const mdTheme = getMarkdownTheme();
    const { mode, chatContainer, transcriptScrollView: scrollView, terminal, tui } = session;
    const handleEvent = Reflect.get(mode, "handleEvent").bind(mode);
    const handleEventLoopLagWarning = Reflect.get(mode, "handleEventLoopLagWarning").bind(mode);
    const flushStrayOutput = Reflect.get(mode, "flushStrayOutput").bind(mode);
    const dismissStrayOutputNotice = Reflect.get(mode, "dismissStrayOutputNotice").bind(mode);

    // Populate >= 60 mixed entries with historyWindowLimit active (30).
    chatContainer.setHistoryWindowLimit(30);
    for (let i = 0; i < 64; i++) {
      if (i % 3 === 0) {
        chatContainer.addChild(
          new Markdown(`### Entry ${i}\n\nAnchor check line ${i} alpha.\nAnchor check line ${i} beta.`, 1, 0, mdTheme),
        );
      } else {
        chatContainer.addChild(new Text(`entry-${i}: line A\nentry-${i}: line B`, 1, 0));
      }
    }
    await session.renderNow();
    assert.equal(scrollView.isFollowingEnd, true);
    assert.ok(scrollView.scrollTop > 20, "transcript must be taller than viewport");

    // Scroll up to a mid-history anchor line (!followEnd).
    scrollView.scrollBy(-Math.max(15, Math.floor(scrollView.scrollTop / 2)));
    await session.renderNow();
    assert.equal(scrollView.isFollowingEnd, false);
    assert.ok(scrollView.scrollTop > 0, "must be scrolled into mid-history");

    const anchorLines = getVisibleViewportLines(session);
    const initialWindowStart = Reflect.get(chatContainer, "lastRenderedWindowStartIndex");
    assert.notEqual(initialWindowStart, undefined, "lastRenderedWindowStartIndex must be recorded");
    terminal.chunks.length = 0;

    // 1. Streaming assistant text deltas (1 line -> 40 wrapped lines).
    const streamStartMsg = makeAssistantMessage("Streaming delta line 1.");
    await handleEvent({ type: "message_start", message: streamStartMsg });
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M1: message_start");

    for (const lineCount of [5, 20, 40]) {
      const text = Array.from(
        { length: lineCount },
        (_, idx) => `Streaming wrapped line ${idx + 1}: ${"x".repeat(45)}`,
      ).join("\n");
      await handleEvent({
        type: "message_update",
        message: makeAssistantMessage(text),
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "more\n", partial: streamStartMsg },
      });
      await session.renderNow();
      assertAnchorPreserved(session, anchorLines, `M1: message_update (${lineCount} lines)`);
    }

    // 2. Tool call lifecycle (start, partial update, end, routine tool grouping).
    for (let t = 0; t < 4; t++) {
      const toolCallId = `chaos-tool-${t}`;
      await handleEvent({
        type: "tool_execution_start",
        toolCallId,
        toolName: "read",
        args: { path: `src/file-${t}.ts` },
      });
      await session.renderNow();
      assertAnchorPreserved(session, anchorLines, `M2: tool_execution_start ${t}`);

      await handleEvent({
        type: "tool_execution_update",
        toolCallId,
        toolName: "read",
        args: { path: `src/file-${t}.ts` },
        partialResult: { content: [{ type: "text", text: `partial output ${t}\nline 2` }], details: {} },
      });
      await session.renderNow();
      assertAnchorPreserved(session, anchorLines, `M2: tool_execution_update ${t}`);

      await handleEvent({
        type: "tool_execution_end",
        toolCallId,
        toolName: "read",
        result: { content: [{ type: "text", text: `done ${t}` }], details: {} },
        isError: false,
      });
      await session.renderNow();
      assertAnchorPreserved(session, anchorLines, `M2: tool_execution_end ${t}`);
    }

    // 3. Turn completion (streamingComponent removed, finalized AssistantMessageComponent added —
    //    explicitly testing transient content-height shrink).
    const finalMsg = makeAssistantMessage("Finalized concise answer.");
    await handleEvent({ type: "message_end", message: finalMsg });
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M3: message_end (transient shrink)");

    await handleEvent({ type: "turn_end", message: finalMsg, toolResults: [] });
    await handleEvent({ type: "agent_end", messages: [finalMsg] });
    await handleEvent({ type: "agent_settled" });
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M3: agent_settled");

    // 4. Multiple new user/assistant turns appended past historyWindowLimit (uncapped pin).
    for (let i = 0; i < 40; i++) {
      chatContainer.addChild(new Text(`appended-past-limit-${i}: hello\nworld`, 1, 0));
    }
    await session.renderNow();
    assert.ok(chatContainer.children.length > 100, "transcript must exceed historyWindowLimit significantly");
    assert.equal(
      Reflect.get(chatContainer, "pinnedWindowStartIndex"),
      initialWindowStart,
      "M4: pinnedWindowStartIndex must remain uncapped and unchanged while !followEnd",
    );
    assertAnchorPreserved(session, anchorLines, "M4: appends past historyWindowLimit");

    // 5. showWarning, showError, showStatus.
    mode.showWarning("Chaos matrix warning");
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M5: showWarning");

    mode.showError("Chaos matrix error");
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M5: showError");

    mode.showStatus("Chaos matrix status");
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M5: showStatus");

    // 6. onEventLoopLagWarning firing repeatedly mid-stream and at idle.
    await handleEvent({ type: "message_start", message: makeAssistantMessage("Stream for lag test") });
    const countBeforeLag = chatContainer.children.length;
    for (let k = 0; k < 5; k++) {
      handleEventLoopLagWarning({ maxLagMs: 120 + k * 10, count: k + 1, windowMs: 1000 });
    }
    assert.equal(
      chatContainer.children.length,
      countBeforeLag,
      "M6: mid-stream lag warnings must not be added to chatContainer",
    );
    assert.equal(
      Reflect.get(mode, "pendingEventLoopLagWarning"),
      undefined,
      "M6: silenced event-loop lag warnings must not buffer transcript notices",
    );
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M6: mid-stream lag warnings deferred");

    await handleEvent({ type: "message_end", message: makeAssistantMessage("Stream for lag test done") });
    await handleEvent({ type: "agent_settled" });
    assert.equal(
      Reflect.get(mode, "pendingEventLoopLagWarning"),
      undefined,
      "M6: pendingEventLoopLagWarning must flush on agent_settled",
    );
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M6: lag warning flushed at agent_settled");

    handleEventLoopLagWarning({ maxLagMs: 95, count: 1, windowMs: 1000 });
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M6: lag warning at idle");

    // 7. Stray stdout/stderr capture notice (ensureStrayOutputNotice / dismiss), both mid-stream and at idle.
    await handleEvent({ type: "message_start", message: makeAssistantMessage("Stream for stray output test") });
    strayOutputCapture.record("stdout", "stray mid-stream output line\n");
    flushStrayOutput();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M7: stray output notice shown mid-stream");
    dismissStrayOutputNotice();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M7: stray output notice dismissed mid-stream");
    await handleEvent({ type: "message_end", message: makeAssistantMessage("Stream for stray output done") });
    await handleEvent({ type: "agent_settled" });

    strayOutputCapture.record("stdout", "stray output line 1\n");
    flushStrayOutput();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M7: stray output notice shown at idle");

    dismissStrayOutputNotice();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M7: stray output notice dismissed at idle");

    // 8. Compaction and branch summary entries appended.
    chatContainer.addChild(
      new CompactionSummaryMessageComponent({
        role: "compactionSummary",
        summary: "Compacted earlier turns into summary.",
        tokensBefore: 50000,
        timestamp: Date.now(),
      }),
    );
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M8: CompactionSummaryMessageComponent");

    chatContainer.addChild(
      new BranchSummaryMessageComponent({
        role: "branchSummary",
        summary: "Branch summary from side exploration.",
        fromId: "branch-1",
        timestamp: Date.now(),
      }),
    );
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M8: BranchSummaryMessageComponent");

    // 9. pi-subagents fleet status widget growing/shrinking (0 -> 5 -> 0 active runs).
    const fleetRuns = Array.from({ length: 5 }, (_, i) => ({
      asyncId: `fleet-${i}`,
      runId: `fleet-${i}`,
      agent: `worker-${i}`,
      model: "anthropic/claude-sonnet-4-6:high",
      status: "running",
      startedAt: Date.now() - i * 1000,
      task: `Task ${i}`,
    }));
    const fleetWidget = new SubagentFleetStatus(
      {
        asyncJobs: new Map(fleetRuns.map((r) => [r.asyncId, r])),
        asyncRuns: new Map(fleetRuns.map((r) => [r.runId, r])),
        workflows: new Map(),
        foregroundControls: new Map(),
        watchers: new Map(),
        nested: new Map(),
        getAsyncRuns: () => fleetRuns,
        getWorkflows: () => [],
        listActiveRuns: () => fleetRuns,
      },
      () => {},
      { maxRows: 5, widgetEnabled: true },
    );
    const fakeTheme = { fg: (_color, text) => text, bold: (text) => text };
    let fleetComponent;
    fleetWidget.setContext({
      hasUI: true,
      ui: {
        theme: fakeTheme,
        setSemanticSurface: (_id, _slot, node) => {
          if (node?.kind === "tree") {
            const lines = (node.nodes ?? []).map((n) => `• ${n.label}${n.status ? ` ${n.status}` : ""}`);
            fleetComponent = new Text(lines.join("\n"), 1, 0);
          }
        },
      },
    });
    assert.ok(fleetComponent, "SubagentFleetStatus should emit a semantic tree surface");
    const statusContainer = Reflect.get(mode, "statusContainer");
    const hostContainer = statusContainer ?? chatContainer;
    hostContainer.addChild(fleetComponent);
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M9: subagents fleet widget 5 runs", true);

    hostContainer.removeChild(fleetComponent);
    fleetWidget.dispose();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M9: subagents fleet widget 0 runs");

    // 10. pi-background-tasks status widget appearing, ticking, and disappearing.
    const bgWidget = new Text("Background tasks: 2 running (00:01)", 1, 0);
    hostContainer.addChild(bgWidget);
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M10: background-tasks widget appear", true);

    bgWidget.setText("Background tasks: 2 running (00:02)\n  task-1: building\n  task-2: testing");
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M10: background-tasks widget tick", true);

    hostContainer.removeChild(bgWidget);
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M10: background-tasks widget disappear");

    // 11. extensions/footer.ts growing/shrinking (1-row -> multi-row -> 1-row).
    const footerGrowth = new Text("Model A: 1.2k tok\nModel B: 3.4k tok\nModel C: 0.8k tok", 1, 0);
    const footerContainer = Reflect.get(mode, "footerContainer") ?? hostContainer;
    footerContainer.addChild(footerGrowth);
    session.footer?.invalidate?.();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M11: footer grow", true);

    footerContainer.removeChild(footerGrowth);
    session.footer?.invalidate?.();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M11: footer shrink");

    // 12. Overlay / modal dialog opening and dismissing while scrolled up.
    const overlayHandle = tui.showOverlay(new Text("Modal overlay dialog\nPress Esc to close", 1, 1));
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M12: overlay open");

    overlayHandle.hide();
    await session.renderNow();
    assertAnchorPreserved(session, anchorLines, "M12: overlay dismissed");

    // Clean resume on scrollToEnd(): isFollowingEnd becomes true, pinnedWindowStartIndex clears,
    // normal historyWindowLimit resumes, and the latest appended message is visible.
    scrollView.scrollToEnd();
    await session.renderNow();
    assert.equal(scrollView.isFollowingEnd, true, "scrollToEnd() must re-arm isFollowingEnd");
    assert.equal(
      Reflect.get(chatContainer, "pinnedWindowStartIndex"),
      undefined,
      "scrollToEnd() must clear pinnedWindowStartIndex",
    );
    assertScrollbackClean(terminal, "scrollToEnd() resume");
    const resumedLines = getVisibleViewportLines(session);
    assert.ok(
      resumedLines.some((l) => l.includes("appended-past-limit-39")),
      "latest appended message must be visible after scrollToEnd()",
    );
  } finally {
    await session.dispose();
  }
});

test("Scenario 5b: Terminal resize while scrolled up preserves anchor region and !followEnd", async () => {
  const session = await createHeadlessTuiSession({ columns: 120, rows: 40, tuiMode: "fullscreen", extensionPaths: [] });
  try {
    const { chatContainer, transcriptScrollView: scrollView, terminal } = session;
    chatContainer.setHistoryWindowLimit(30);
    for (let i = 0; i < 60; i++) {
      chatContainer.addChild(
        new Text(`resize-entry-${i}:\n${"word ".repeat(18)}\nline-3-${i}`, 1, 0),
      );
    }
    await session.renderNow();

    scrollView.scrollBy(-Math.max(15, Math.floor(scrollView.scrollTop / 2)));
    await session.renderNow();
    assert.equal(scrollView.isFollowingEnd, false);
    const beforeLines = getVisibleViewportLines(session);
    const anchorMatch = beforeLines.find((l) => /resize-entry-(\d+)/.test(l))?.match(/resize-entry-(\d+)/);
    assert.ok(anchorMatch, "must find an anchor entry in viewport before resize");
    const anchorId = Number(anchorMatch[1]);
    terminal.chunks.length = 0;

    // Narrower terminal -> lines wrap more.
    terminal.resize(70, 35);
    await session.renderNow();
    assert.equal(scrollView.isFollowingEnd, false, "narrow resize must keep isFollowingEnd === false");
    assert.ok(scrollView.scrollTop > 0, "narrow resize must not jump scrollTop to 0");
    assertScrollbackClean(terminal, "resize narrower");

    // Wider terminal -> lines unwrap.
    terminal.resize(130, 45);
    await session.renderNow();
    assert.equal(scrollView.isFollowingEnd, false, "wide resize must keep isFollowingEnd === false");
    assert.ok(scrollView.scrollTop > 0, "wide resize must not jump scrollTop to 0");
    assertScrollbackClean(terminal, "resize wider");

    const afterLines = getVisibleViewportLines(session);
    const nearbyVisible = afterLines.some((l) => {
      const m = l.match(/resize-entry-(\d+)/);
      return m !== null && Math.abs(Number(m[1]) - anchorId) <= 15;
    });
    assert.equal(nearbyVisible, true, `anchor region around resize-entry-${anchorId} must remain near viewport`);
  } finally {
    await session.dispose();
  }
});

test("Scenario 5c: TuiMainScreen no-\\x1b[3J and deferred-diagnostics guard", async () => {
  const session = await createHeadlessTuiSession({ columns: 120, rows: 40, tuiMode: "regular", extensionPaths: [] });
  try {
    const { mode, chatContainer, terminal } = session;
    const handleEvent = Reflect.get(mode, "handleEvent").bind(mode);
    const handleEventLoopLagWarning = Reflect.get(mode, "handleEventLoopLagWarning").bind(mode);

    for (let i = 0; i < 60; i++) {
      chatContainer.addChild(new Text(`main-screen-entry-${i}`, 1, 0));
    }
    await session.renderNow();
    terminal.chunks.length = 0;

    // Start streaming and fire repeated lag warnings mid-stream.
    const startMsg = makeAssistantMessage("Main screen streaming line 1");
    await handleEvent({ type: "message_start", message: startMsg });
    const countDuringStream = chatContainer.children.length;

    handleEventLoopLagWarning({ maxLagMs: 110, count: 1, windowMs: 1000 });
    handleEventLoopLagWarning({ maxLagMs: 220, count: 2, windowMs: 1000 });
    assert.equal(
      chatContainer.children.length,
      countDuringStream,
      "TuiMainScreen: mid-stream lag warnings must not be added to chatContainer",
    );
    assert.equal(
      Reflect.get(mode, "pendingEventLoopLagWarning"),
      undefined,
      "TuiMainScreen: silenced event-loop lag warnings must not buffer transcript notices",
    );

    // Tail updates + footer invalidation + status update must not emit \x1b[3J.
    await handleEvent({
      type: "message_update",
      message: makeAssistantMessage("Main screen streaming line 1\nMain screen streaming line 2"),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "\nMain screen streaming line 2", partial: startMsg },
    });
    session.footer?.invalidate?.();
    mode.showStatus("Main screen status");
    await session.renderNow();
    assertScrollbackClean(terminal, "TuiMainScreen tail update");

    // Settle turn -> deferred lag warning flushes once.
    const doneMsg = makeAssistantMessage("Main screen streaming done");
    await handleEvent({ type: "message_end", message: doneMsg });
    await handleEvent({ type: "agent_settled" });
    await session.renderNow();
    assert.equal(
      Reflect.get(mode, "pendingEventLoopLagWarning"),
      undefined,
      "TuiMainScreen: pendingEventLoopLagWarning must flush on agent_settled",
    );
    assertScrollbackClean(terminal, "TuiMainScreen agent_settled");
  } finally {
    await session.dispose();
  }
});
