import { test } from "node:test";
import assert from "node:assert/strict";
import { historyEntries, historyDay } from "../src/history.js";

const repos = [
  { id: "old", fullName: "Owner/Old", savedAt: "2026-10-01T12:00:00Z" },
  { id: "missing", fullName: "Owner/Missing" },
  { id: "new", fullName: "Owner/New", savedAt: "2026-11-01T12:00:00Z" },
  { id: "invalid", fullName: "Other/Invalid", savedAt: "no date" }
];
test("newest saved first; missing/invalid dates last; input unchanged", () => {
  assert.deepEqual(historyEntries(repos).map(entry => entry.repo.id), ["new", "old", "invalid", "missing"]);
  assert.equal(repos[0].id, "old");
});
test("case-insensitive trimmed full-name search", () => {
  assert.deepEqual(historyEntries(repos, " OWNER/NEW ").map(entry => entry.repo.id), ["new"]);
  assert.equal(historyEntries(repos, "absent").length, 0);
  assert.deepEqual(historyEntries([]), []);
});
test("local day grouping, unknown dates and no fallback to GitHub creation", () => {
  assert.equal(historyDay(new Date(2026, 10, 7, 0, 5).getTime()), "2026-11-07");
  assert.equal(historyDay(NaN), "unknown");
  assert.equal(historyDay(historyEntries([{ id: "a", fullName: "a/b", createdAt: "2026-01-01" }])[0].at), "unknown");
  assert.equal(historyDay(historyEntries([{ id: "a", savedAt: null }])[0].at), "unknown");
});
