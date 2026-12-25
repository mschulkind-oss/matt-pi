import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { headlessInvocation, inspectorWanted } from "../../extensions/pi-inspector.ts";

describe("pi-inspector headless gating", () => {
  it("opens by default for interactive TTY sessions inside a jail", () => {
    assert.equal(inspectorWanted({ YOLO_JAIL: "1" }, { argv: [], stdoutIsTTY: true }), true);
    assert.equal(
      inspectorWanted({ YOLO_JAIL: "1" }, { argv: ["--model", "sonnet"], stdoutIsTTY: true }),
      true,
    );
  });

  it("stays closed by default when stdout is non-TTY", () => {
    assert.equal(inspectorWanted({ YOLO_JAIL: "1" }, { argv: [], stdoutIsTTY: false }), false);
    assert.equal(headlessInvocation([], false), true);
  });

  it("stays closed by default for -p, --print, --mode json, and --mode rpc", () => {
    for (const argv of [
      ["-p", "hello"],
      ["--print"],
      ["--mode", "json"],
      ["--mode", "rpc"],
      ["--mode=json"],
      ["--mode=rpc"],
    ]) {
      assert.equal(
        inspectorWanted({ YOLO_JAIL: "1" }, { argv, stdoutIsTTY: true }),
        false,
        `expected inspectorWanted=false for argv=${JSON.stringify(argv)}`,
      );
    }
  });

  it("stops scanning flags at --", () => {
    assert.equal(
      inspectorWanted({ YOLO_JAIL: "1" }, { argv: ["--", "-p", "--mode", "json"], stdoutIsTTY: true }),
      true,
    );
    assert.equal(
      inspectorWanted({ YOLO_JAIL: "1" }, { argv: ["--mode", "text", "prompt"], stdoutIsTTY: true }),
      true,
    );
  });

  it("opens in headless or non-TTY runs when PI_INSPECTOR=1 is explicitly set", () => {
    assert.equal(
      inspectorWanted({ YOLO_JAIL: "1", PI_INSPECTOR: "1" }, { argv: ["-p"], stdoutIsTTY: false }),
      true,
    );
    assert.equal(
      inspectorWanted({ PI_INSPECTOR: "1" }, { argv: ["--mode", "json"], stdoutIsTTY: false }),
      true,
    );
  });

  it("stays closed when PI_INSPECTOR=0 even in interactive jail TTY sessions", () => {
    assert.equal(
      inspectorWanted({ YOLO_JAIL: "1", PI_INSPECTOR: "0" }, { argv: [], stdoutIsTTY: true }),
      false,
    );
  });

  it("stays closed outside a jail unless PI_INSPECTOR=1", () => {
    assert.equal(inspectorWanted({}, { argv: [], stdoutIsTTY: true }), false);
  });
});
