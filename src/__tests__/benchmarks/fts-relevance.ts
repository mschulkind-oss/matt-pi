import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

import { buildContent } from "../../fts-index.ts";
// Run against a frozen ParsedSession[] snapshot, not a live index/database.
const path = process.argv[2];
if (!path)
  throw new Error(
    "Usage: node --import tsx src/__tests__/benchmarks/fts-relevance.ts <parsed-session-snapshot.json>",
  );
const snapshot = readFileSync(path, "utf8");
const sessions = JSON.parse(snapshot);
console.log(
  JSON.stringify({
    snapshotSha256: createHash("sha256").update(snapshot).digest("hex"),
  }),
);
const db = new DatabaseSync(":memory:");
db.exec(
  "CREATE VIRTUAL TABLE flat USING fts5(id UNINDEXED,name,content, tokenize='porter unicode61'); CREATE VIRTUAL TABLE split USING fts5(id UNINDEXED,name,content,added, tokenize='porter unicode61'); CREATE VIRTUAL TABLE base USING fts5(id UNINDEXED,name,content, tokenize='porter unicode61');",
);
let user = 0,
  args = 0,
  state = 0;
for (const s of sessions) {
  const authored = buildContent({ ...s, customText: "", toolArgText: "" });
  const added = [s.customText, s.toolArgText].filter(Boolean).join("\n\n");
  db.prepare("INSERT INTO flat VALUES (?,?,?)").run(
    s.id,
    s.name ?? "",
    buildContent(s),
  );
  db.prepare("INSERT INTO base VALUES (?,?,?)").run(
    s.id,
    s.name ?? "",
    authored,
  );
  db.prepare("INSERT INTO split VALUES (?,?,?,?)").run(
    s.id,
    s.name ?? "",
    authored,
    added,
  );
  user += s.userMessages.join("\n").length;
  args += (s.toolArgText ?? "").length;
  state += (s.customText ?? "").length;
}
const byId = new Map(sessions.map((s) => [s.id, s]));
const freq = new Map<string, number>();
for (const s of sessions)
  for (const w of new Set<string>(
    s.userMessages
      .join(" ")
      .toLowerCase()
      .match(/[a-z][a-z0-9-]{8,}/g) ?? [],
  ))
    freq.set(w, (freq.get(w) ?? 0) + 1);
const candidates = [...freq]
  .filter(([, n]) => n <= 3)
  .map(([w]) => w)
  .slice(0, 800);
const queries = candidates.filter((w) =>
  db
    .prepare(
      "SELECT id FROM base WHERE base MATCH ? ORDER BY bm25(base) LIMIT 10",
    )
    .all(`"${w}"`)
    .some((r) =>
      (byId.get(r.id) as any).userMessages.join("\n").toLowerCase().includes(w),
    ),
);
console.log(
  JSON.stringify({
    date: new Date().toISOString(),
    sessions: sessions.length,
    candidates: candidates.length,
    eligible: queries.length,
    userChars: user,
    argChars: args,
    stateChars: state,
  }),
);
for (const weight of [null, 1, 2, 5, 10, 20, 50, 100]) {
  const table = weight === null ? "flat" : "split";
  const bm = weight === null ? "bm25(flat)" : `bm25(split,0,1,1,${1 / weight})`;
  const lost = [];
  for (const w of queries) {
    const rows = db
      .prepare(
        `SELECT id FROM ${table} WHERE ${table} MATCH ? ORDER BY ${bm} LIMIT 10`,
      )
      .all(`"${w}"`);
    if (
      !rows.some((r) =>
        (byId.get(r.id) as any).userMessages
          .join("\n")
          .toLowerCase()
          .includes(w),
      )
    )
      lost.push(w);
  }
  console.log(
    JSON.stringify({
      authoredToAdded: weight ?? "flat",
      loss: lost.length,
      percent: (100 * lost.length) / queries.length,
      lost,
    }),
  );
}
