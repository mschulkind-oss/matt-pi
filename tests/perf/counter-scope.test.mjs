import "./perf-resolver.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { CounterScope, withCounterScope } from "./counter-scope.mjs";
import { evaluateTier1Budget } from "./budgets.mjs";

const require = createRequire(import.meta.url);
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const cp = require("node:child_process");

test("CounterScope restores all hooks unconditionally in finally on success", async () => {
  const origExistsSync = fs.existsSync;
  const origReaddir = fsp.readdir;
  const origSpawn = cp.spawn;

  const fakeTui = { requestRender() {} };
  const origRequestRender = fakeTui.requestRender;

  class FakeContainer {
    renderVersion() {
      return 1;
    }
  }
  const origContainerRenderVersion = FakeContainer.prototype.renderVersion;

  class FakeSessionManager {
    buildSessionProjection() {
      return { messages: [] };
    }
  }
  const origBuildSessionProjection = FakeSessionManager.prototype.buildSessionProjection;

  const child = { renderVersion: () => 2 };
  const origChildRenderVersion = child.renderVersion;

  const { counters } = await withCounterScope(
    {
      tui: fakeTui,
      trackedContainers: [{ children: [child] }],
      ContainerClass: FakeContainer,
      SessionManagerClass: FakeSessionManager,
    },
    async (scope) => {
      assert.notEqual(fs.existsSync, origExistsSync);
      assert.notEqual(fsp.readdir, origReaddir);
      assert.notEqual(cp.spawn, origSpawn);
      assert.notEqual(fakeTui.requestRender, origRequestRender);
      assert.notEqual(FakeContainer.prototype.renderVersion, origContainerRenderVersion);
      assert.notEqual(FakeSessionManager.prototype.buildSessionProjection, origBuildSessionProjection);
      assert.notEqual(child.renderVersion, origChildRenderVersion);

      existsSync(".");
      await readdir(".");
      fakeTui.requestRender();
      child.renderVersion();
      new FakeContainer().renderVersion();
      new FakeSessionManager().buildSessionProjection();
      scope.recordFrame();
    },
  );

  assert.equal(fs.existsSync, origExistsSync);
  assert.equal(fsp.readdir, origReaddir);
  assert.equal(cp.spawn, origSpawn);
  assert.equal(fakeTui.requestRender, origRequestRender);
  assert.equal(FakeContainer.prototype.renderVersion, origContainerRenderVersion);
  assert.equal(FakeSessionManager.prototype.buildSessionProjection, origBuildSessionProjection);
  assert.equal(child.renderVersion, origChildRenderVersion);

  assert.equal(counters.framesRendered, 1);
  assert.equal(counters.fsSyncCalls, 1);
  assert.equal(counters.fsReaddirCalls, 1);
  assert.equal(counters.requestRenderCalls, 1);
  assert.equal(counters.childRenderVersionCalls, 1);
  assert.equal(counters.containerRenderVersionCalls, 1);
  assert.equal(counters.buildSessionProjectionCalls, 1);
});

test("CounterScope restores all hooks in finally even when scenario throws", async () => {
  const origExistsSync = fs.existsSync;
  const origSpawn = cp.spawn;
  const fakeTui = { requestRender() {} };
  const origRequestRender = fakeTui.requestRender;

  await assert.rejects(
    () =>
      withCounterScope({ tui: fakeTui }, () => {
        assert.notEqual(fs.existsSync, origExistsSync);
        throw new Error("boom");
      }),
    /boom/,
  );

  assert.equal(fs.existsSync, origExistsSync);
  assert.equal(cp.spawn, origSpawn);
  assert.equal(fakeTui.requestRender, origRequestRender);
});

test("CounterScope fails when framesRendered === 0", async () => {
  const origExistsSync = fs.existsSync;
  await assert.rejects(
    () =>
      withCounterScope({}, () => {
        // Deliberately render 0 frames.
      }),
    /framesRendered === 0/,
  );
  assert.equal(fs.existsSync, origExistsSync);
});

test("evaluateTier1Budget catches violations and passes clean counters", () => {
  const clean = evaluateTier1Budget("idle-all-extensions", {
    framesRendered: 1,
    idleRequestRenderCalls: 0,
    fsSyncCalls: 0,
    fsReaddirCalls: 0,
    spawnCalls: 0,
  });
  assert.equal(clean.pass, true);
  assert.deepEqual(clean.violations, []);

  const dirty = evaluateTier1Budget("idle-all-extensions", {
    framesRendered: 0,
    idleRequestRenderCalls: 3,
    fsSyncCalls: 2,
    fsReaddirCalls: 1,
    spawnCalls: 1,
  });
  assert.equal(dirty.pass, false);
  assert.equal(dirty.violations.length, 5);
});
