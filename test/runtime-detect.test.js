import assert from "node:assert/strict";
import test from "node:test";
import {
  describeRuntime, logIsStale, goImageFor, goMainPackage, packageJsonIsSidecar, parsePyLauncher, pickPython,
  pythonImageFor, requiresPythonFrom, satisfiesPython, venvVersionFrom
} from "../server/runtime-detect.js";
import { nodePlan } from "../server/node-plan.js";

const PY_LIST = ` -V:3.14 *        C:\\Python314\\python.exe
 -V:3.13          C:\\Users\\x\\Python313\\python.exe
 -V:3.11          C:\\Python311\\python.exe
 -V:3.10          C:\\Users\\x\\Python310\\python.exe`;

test("requires-python >=3.12,<3.14 picks 3.13, never the 3.11 on PATH (row-bot)", () => {
  const spec = requiresPythonFrom({ pyproject: 'name = "x"\nrequires-python = ">=3.12,<3.14"\n' });
  assert.equal(spec, ">=3.12,<3.14");
  assert.equal(pickPython(parsePyLauncher(PY_LIST), spec).tag, "3.13");
});

test("without a spec prefer the newest <= 3.13 over bleeding-edge 3.14", () => {
  assert.equal(pickPython(parsePyLauncher(PY_LIST), "").tag, "3.13");
});

test(".python-version pins the minor version and wins over pyproject", () => {
  const spec = requiresPythonFrom({ pyproject: 'requires-python = ">=3.9"', pythonVersionFile: "3.10.14\n" });
  assert.equal(spec, "==3.10");
  assert.equal(pickPython(parsePyLauncher(PY_LIST), spec).tag, "3.10");
});

test("unsatisfiable spec returns null so the UI can say what is missing", () => {
  assert.equal(pickPython(parsePyLauncher(PY_LIST), ">=3.15"), null);
});

test("spec operators", () => {
  assert.ok(satisfiesPython([3, 12], "~=3.11"));
  assert.ok(!satisfiesPython([4, 0], "~=3.11"));
  assert.ok(!satisfiesPython([3, 13], "!=3.13"));
  assert.ok(satisfiesPython([3, 12], "==3.12.*"));
  assert.ok(satisfiesPython([3, 12], ">=3"));
  assert.ok(!satisfiesPython([3, 11], ">3.11"));
});

test("existing venv version is read from pyvenv.cfg", () => {
  assert.deepEqual(venvVersionFrom("home = C:\\Python311\nversion = 3.11.9\n"), [3, 11]);
  assert.equal(venvVersionFrom(""), null);
});

test("container python image follows the spec", () => {
  assert.equal(pythonImageFor(">=3.12,<3.14"), "python:3.13");
  assert.equal(pythonImageFor("<3.12"), "python:3.11");
  assert.equal(pythonImageFor(""), "python:3.13");
});

test("Go main package: root main wins, else cmd/<repo-name> (ARTEX)", () => {
  assert.equal(goMainPackage(["main.go", "cmd/tool/main.go"], "x"), ".");
  const artex = ["cmd/artex/main.go", "cmd/artex-runner/main.go", "cmd/artex-archive-check/main.go", "cmd/artex/main_test.go"];
  assert.equal(goMainPackage(artex, "ARTEX"), "./cmd/artex");
  assert.equal(goMainPackage(["cmd/artex/main.go"], "artex-global"), "./cmd/artex");
  assert.equal(goMainPackage([], "x"), null);
});

test("Go container image follows go.mod", () => {
  assert.equal(goImageFor("module x\n\ngo 1.26.11\n"), "golang:1.26");
  assert.equal(goImageFor(""), "golang:1");
});

test("SDK package.json next to go.mod is a sidecar (CasaOS); a vite app is not", () => {
  assert.ok(packageJsonIsSidecar({ scripts: { start: "yarn generate:local && yarn build" }, devDependencies: { typescript: "4" } }));
  assert.ok(!packageJsonIsSidecar({ scripts: { dev: "vite" }, devDependencies: { vite: "6" } }));
  assert.ok(!packageJsonIsSidecar({ scripts: { dev: "node server.js" } }));
});

test("yarn: lockfile, packageManager or a script calling yarn all select yarn", () => {
  assert.equal(nodePlan({ scripts: { dev: "vite" } }, false, true, true).install.label, "yarn install");
  assert.equal(nodePlan({ packageManager: "yarn@4.5.0", scripts: { start: "node ." } }, false, true).start.label, "yarn run start");
  assert.equal(nodePlan({ scripts: { start: "yarn generate && yarn build" } }, false, true).install.cmd, "yarn");
  assert.equal(nodePlan({ scripts: { start: "node index.js" } }, false, true).start.label, "npm start");
});

test("diagnosis facts name the Python requirement, installed versions and current venv", () => {
  const lines = describeRuntime({
    commands: { type: "Python", pythonSpec: ">=3.12,<3.14", install: { label: "x" } },
    installed: parsePyLauncher(PY_LIST),
    venvVersion: [3, 11]
  }).join("\n");
  assert.match(lines, />=3\.12,<3\.14/);
  assert.match(lines, /3\.14, 3\.13, 3\.11, 3\.10/);
  assert.match(lines, /Python 3\.11/);
  assert.deepEqual(describeRuntime({ commands: null }), []);
  assert.match(describeRuntime({ commands: { type: "Go", goPackage: "./cmd/artex" } }).join(" "), /\.\/cmd\/artex/);
});

test("a log whose last command differs from today's detection is stale", () => {
  const go = { type: "Go", install: { label: "go mod download" }, start: { label: "go run ./cmd/artex" } };
  assert.ok(logIsStale("\n\n$ go run .\nno Go files\n", go));
  assert.ok(!logIsStale("\n\n$ go run ./cmd/artex\nboom\n", go));
  assert.ok(!logIsStale("\n\n$ [AI-fix] npm install --force\n", go));
  const py = { type: "Python", install: { label: "venv…", steps: [{ label: "py -3.13 -m venv .venv" }, { label: "(.venv) pip install -r requirements.txt" }] } };
  assert.ok(!logIsStale("$ (.venv) pip install -r requirements.txt\nERROR", py));
  assert.ok(!logIsStale("", py));
});
