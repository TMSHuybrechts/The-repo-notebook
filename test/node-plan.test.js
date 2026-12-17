import assert from "node:assert/strict";
import test from "node:test";
import { nodePlan } from "../server/node-plan.js";

test("pnpm declaration and lockfile select pnpm for install and start", () => {
  for (const [packageManager, lock] of [["pnpm@10.28.1", false], [undefined, true]]) {
    const plan = nodePlan({ packageManager, scripts: { dev: "example" } }, lock, true);
    assert.equal(plan.install.label, "pnpm install");
    assert.deepEqual(plan.start.args, ["run", "dev"]);
    assert.equal(plan.start.cmd, "pnpm");
  }
});

test("explicit npm wins over a stray pnpm lockfile", () => {
  assert.equal(nodePlan({packageManager: "npm@11", scripts: {start:"node app.js"}}, true, true).start.label, "npm start");
});

test("bare Unix launcher is not offered on native Windows; Linux plan remains usable", () => {
  const pkg = { scripts: { start: "./local-runner" } };
  assert.equal(nodePlan(pkg, false, true).start, null);
  assert.match(nodePlan(pkg, false, true).startReason, /Windows/);
  assert.equal(nodePlan(pkg, false, false).start.label, "npm start");
  assert.equal(nodePlan({}, false, true).start, null);
});
