// Architecture and invariants: docs/reference/self-profiling-harness.md
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const cp = require("node:child_process");

const FS_SYNC_METHODS = [
  "readFileSync",
  "statSync",
  "lstatSync",
  "existsSync",
  "readdirSync",
  "accessSync",
  "realpathSync",
];

const CP_OTHER_METHODS = [
  "spawnSync",
  "execSync",
  "execFileSync",
  "exec",
  "execFile",
];

/**
 * Deterministic resource & structural counter scope.
 * Installs reversible hooks before a scenario phase, unconditionally restores
 * every hook in `finally`, and fails if `framesRendered === 0`.
 */
export class CounterScope {
  #restorers = [];
  #installed = false;
  #restored = false;
  #inIdleWindow = false;

  framesRendered = 0;
  requestRenderCalls = 0;
  idleRequestRenderCalls = 0;
  fsSyncCalls = 0;
  fsReaddirCalls = 0;
  spawnCalls = 0;
  otherProcessCalls = 0;
  childRenderVersionCalls = 0;
  containerRenderVersionCalls = 0;
  buildSessionProjectionCalls = 0;
  turnBoundaries = 0;
  fsSyncByMethod = Object.create(null);

  /**
   * @param {object} [options]
   * @param {object} [options.tui]
   * @param {Array<{ children?: Array<{ renderVersion?: Function }> }>} [options.trackedContainers]
   * @param {Function} [options.ContainerClass]
   * @param {Function} [options.SessionManagerClass]
   */
  constructor(options = {}) {
    this.options = options;
  }

  install() {
    if (this.#installed) return this;
    this.#installed = true;
    this.#restored = false;

    for (const method of FS_SYNC_METHODS) {
      const orig = fs[method];
      if (typeof orig !== "function") continue;
      this.fsSyncByMethod[method] = 0;
      const scope = this;
      const patched = function patchedFsSync(...args) {
        scope.fsSyncCalls++;
        scope.fsSyncByMethod[method]++;
        return orig.apply(this, args);
      };
      Object.assign(patched, orig);
      fs[method] = patched;
      this.#restorers.push(() => {
        fs[method] = orig;
      });
    }

    const origReaddir = fs.readdir;
    if (typeof origReaddir === "function") {
      const scope = this;
      fs.readdir = function patchedFsReaddir(...args) {
        scope.fsReaddirCalls++;
        return origReaddir.apply(this, args);
      };
      this.#restorers.push(() => {
        fs.readdir = origReaddir;
      });
    }

    const origFspReaddir = fsp.readdir;
    if (typeof origFspReaddir === "function") {
      const scope = this;
      fsp.readdir = function patchedFspReaddir(...args) {
        scope.fsReaddirCalls++;
        return origFspReaddir.apply(this, args);
      };
      this.#restorers.push(() => {
        fsp.readdir = origFspReaddir;
      });
    }

    const origSpawn = cp.spawn;
    if (typeof origSpawn === "function") {
      const scope = this;
      cp.spawn = function patchedSpawn(...args) {
        scope.spawnCalls++;
        return origSpawn.apply(this, args);
      };
      this.#restorers.push(() => {
        cp.spawn = origSpawn;
      });
    }

    for (const method of CP_OTHER_METHODS) {
      const orig = cp[method];
      if (typeof orig !== "function") continue;
      const scope = this;
      cp[method] = function patchedCpOther(...args) {
        scope.otherProcessCalls++;
        return orig.apply(this, args);
      };
      this.#restorers.push(() => {
        cp[method] = orig;
      });
    }

    syncBuiltinESMExports();

    const { tui, trackedContainers, ContainerClass, SessionManagerClass } = this.options;

    if (tui && typeof tui.requestRender === "function") {
      const origRequestRender = tui.requestRender;
      const scope = this;
      tui.requestRender = function patchedRequestRender(...args) {
        scope.requestRenderCalls++;
        if (scope.#inIdleWindow) {
          scope.idleRequestRenderCalls++;
        }
        return origRequestRender.apply(this, args);
      };
      this.#restorers.push(() => {
        tui.requestRender = origRequestRender;
      });
    }

    if (ContainerClass?.prototype && typeof ContainerClass.prototype.renderVersion === "function") {
      const origContainerRenderVersion = ContainerClass.prototype.renderVersion;
      const scope = this;
      ContainerClass.prototype.renderVersion = function patchedContainerRenderVersion(...args) {
        scope.containerRenderVersionCalls++;
        return origContainerRenderVersion.apply(this, args);
      };
      this.#restorers.push(() => {
        ContainerClass.prototype.renderVersion = origContainerRenderVersion;
      });
    }

    if (Array.isArray(trackedContainers)) {
      for (const container of trackedContainers) {
        const children = container?.children;
        if (!Array.isArray(children)) continue;
        for (const child of children) {
          if (!child || typeof child.renderVersion !== "function") continue;
          const hadOwn = Object.prototype.hasOwnProperty.call(child, "renderVersion");
          const origChildRenderVersion = child.renderVersion;
          const scope = this;
          child.renderVersion = function patchedChildRenderVersion(...args) {
            scope.childRenderVersionCalls++;
            return origChildRenderVersion.apply(this, args);
          };
          this.#restorers.push(() => {
            if (hadOwn) {
              child.renderVersion = origChildRenderVersion;
            } else {
              delete child.renderVersion;
            }
          });
        }
      }
    }

    if (SessionManagerClass?.prototype && typeof SessionManagerClass.prototype.buildSessionProjection === "function") {
      const origBuildSessionProjection = SessionManagerClass.prototype.buildSessionProjection;
      const scope = this;
      SessionManagerClass.prototype.buildSessionProjection = function patchedBuildSessionProjection(...args) {
        scope.buildSessionProjectionCalls++;
        return origBuildSessionProjection.apply(this, args);
      };
      this.#restorers.push(() => {
        SessionManagerClass.prototype.buildSessionProjection = origBuildSessionProjection;
      });
    }

    return this;
  }

  markIdle(idle) {
    this.#inIdleWindow = Boolean(idle);
  }

  recordFrame(count = 1) {
    this.framesRendered += count;
  }

  recordTurnBoundary(count = 1) {
    this.turnBoundaries += count;
  }

  snapshot() {
    return {
      framesRendered: this.framesRendered,
      requestRenderCalls: this.requestRenderCalls,
      idleRequestRenderCalls: this.idleRequestRenderCalls,
      fsSyncCalls: this.fsSyncCalls,
      fsReaddirCalls: this.fsReaddirCalls,
      spawnCalls: this.spawnCalls,
      otherProcessCalls: this.otherProcessCalls,
      childRenderVersionCalls: this.childRenderVersionCalls,
      containerRenderVersionCalls: this.containerRenderVersionCalls,
      buildSessionProjectionCalls: this.buildSessionProjectionCalls,
      turnBoundaries: this.turnBoundaries,
      fsSyncByMethod: { ...this.fsSyncByMethod },
    };
  }

  restore() {
    if (this.#restored) return;
    this.#restored = true;
    while (this.#restorers.length > 0) {
      const restoreFn = this.#restorers.pop();
      try {
        restoreFn();
      } catch {
        // Best-effort restore of remaining hooks.
      }
    }
    syncBuiltinESMExports();
  }
}

/**
 * Run an async or sync scenario callback inside a CounterScope.
 * Restores all hooks unconditionally in `finally` and fails if `framesRendered === 0`.
 * @template T
 * @param {object} options
 * @param {(scope: CounterScope) => Promise<T> | T} fn
 * @returns {Promise<{ result: T, counters: ReturnType<CounterScope["snapshot"]> }>}
 */
export async function withCounterScope(options, fn) {
  const scope = new CounterScope(options).install();
  let fnSucceeded = false;
  let result;
  try {
    result = await fn(scope);
    fnSucceeded = true;
  } finally {
    scope.restore();
  }
  if (fnSucceeded && scope.framesRendered === 0) {
    throw new Error("CounterScope: scenario rendered 0 frames (framesRendered === 0)");
  }
  return { result, counters: scope.snapshot() };
}
