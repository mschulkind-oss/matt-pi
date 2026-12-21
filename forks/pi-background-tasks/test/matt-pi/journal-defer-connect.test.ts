import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

import { TaskJournal } from "../../journal.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

describe("task journal deferred connect", () => {
  test("open with deferConnect returns before touching the database", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pi-journal-defer-"));
    const file = path.join(dir, "state", "journal.sqlite");
    const journal = TaskJournal.open({
      deferConnect: true,
      identity: { cwd: dir, piSessionFile: "/s.jsonl", piSessionId: "session-1" },
      path: file,
    });
    cleanups.push(async () => {
      journal.close();
      await rm(dir, { force: true, recursive: true });
    });
    try {
      // No synchronous connect: the directory the connect would create is absent.
      expect(existsSync(path.join(dir, "state"))).toBe(false);
      // A write decided in the gap queues instead of dropping.
      journal.deliveryDecided({
        deliveryKey: "manager-1:completion:task-1",
        kind: "completion",
        managerId: "manager-1",
        notify: "suppressed",
        taskId: "task-1",
        wakeRequested: true,
      });
      const deadline = Date.now() + 5000;
      let rows: { delivery_key: string }[] = [];
      for (;;) {
        if (existsSync(file)) {
          const db = new Database(file, { readonly: true });
          try {
            rows = db
              .prepare("SELECT delivery_key FROM deliveries WHERE delivery_key = ?")
              .all("manager-1:completion:task-1") as { delivery_key: string }[];
          } catch {
            rows = [];
          } finally {
            db.close();
          }
          if (rows.length > 0) break;
        }
        if (Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(rows.map((row) => row.delivery_key)).toEqual(["manager-1:completion:task-1"]);
    } finally {
      journal.close();
    }
  });
});
