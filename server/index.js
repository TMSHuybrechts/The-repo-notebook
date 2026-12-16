import { nodePlan } from "./node-plan.js";
import { packageRuntime } from "./package-runtime.js";
import {
  describeRuntime, goImageFor, goMainPackage, packageJsonIsSidecar, staleNote, parsePyLauncher, pickPython,
  pythonImageFor, requiresPythonFrom, satisfiesPython, venvVersionFrom
} from "./runtime-detect.js";
import express from "express";
import fs from "node:fs/promises";
import { createReadStream, readFileSync, unlinkSync, existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildGraph } from "./graph.js";
import { buildSuggestions, tasteQueries } from "./suggest.js";
import { AUTOFIX_MAX_ROUNDS, buildAutofixPrompt, parseAutofixPlan, validateCommand } from "./autofix.js";
import { createRepoNotebookMcpServer, MCP_VERSION } from "../mcp/server.js";
import { normalizeLocale, translate } from "../shared/i18n.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const dataDir = process.env.RN_DATA_DIR
  || (process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "RepoNotebook", "data")
    : path.join(root, "data"));
const storePath = path.join(dataDir, "notebook.json");
const clonesDir = path.join(dataDir, "clones");
const runsDir = path.join(dataDir, "runs");
const production = process.argv.includes("--production") || process.env.NODE_ENV === "production";
const port = Number(process.env.PORT || 5188);
const running = new Map();
const terminalSessions = new Map();
let trendingCache = { fetchedAt: "", repos: [] };

const app = express();

// Language is a presentation preference; it never changes stored repository data.
app.use((req, res, next) => {
  req.locale = normalizeLocale((req.get("Accept-Language") || "en").split(/[,;]/)[0]);
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    if (req.path.startsWith("/api/") && body && typeof body === "object" && !Array.isArray(body)) {
      body = { ...body };
      for (const key of ["error", "portWarning"]) {
        if (typeof body[key] === "string") body[key] = translate(body[key], [], req.locale);
      }
    }
    return sendJson(body);
  };
  next();
});

// --- Localhost guard -------------------------------------------------------
// This app clones, installs and RUNS arbitrary code, so it must only ever be
// driven by you on this machine — never by a website you happen to visit.
//   * Host allowlist  → blocks DNS-rebinding (a hostile domain re-pointed at
//     127.0.0.1 still sends its own Host header, which we reject).
//   * Origin check     → blocks cross-site CSRF POSTs (browsers attach Origin
//     to cross-origin state-changing requests; same-origin/no-origin pass).
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
// app://obsidian.md = the Obsidian plugin (obsidian-plugin/). A plugin already
// has full Node access on this machine, so allowing its origin adds no new
// exposure — it only lets the plugin's POSTs pass the CSRF check.
const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, "app://obsidian.md"]);
app.use((req, res, next) => {
  if (!allowedHosts.has(req.headers.host)) {
    return res.status(403).json({ error: "Forbidden host." });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      return res.status(403).json({ error: "Forbidden origin." });
    }
  }
  next();
});

app.use(express.json({ limit: "1mb" }));

// --- MCP over HTTP ----------------------------------------------------------
// The same tools as mcp/server.js (stdio), served as stateless MCP Streamable
// HTTP on /mcp. It sits behind the localhost host/origin guard above, so only
// local clients (Claude Code, Codex CLI, a tunnel you start yourself) reach it.
const mcpEndpoint = `http://127.0.0.1:${port}/mcp`;
app.get("/api/mcp/status", (_req, res) => {
  res.json({
    enabled: true,
    name: "repo-notebook",
    version: MCP_VERSION,
    transports: ["streamable-http", "stdio"],
    endpoint: mcpEndpoint,
    stdio: `node ${path.join(root, "mcp", "server.js")}`,
    localOnly: true
  });
});

app.post("/mcp", async (req, res) => {
  const server = createRepoNotebookMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal MCP error" }, id: null });
    }
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

for (const method of ["get", "delete"]) {
  app[method]("/mcp", (_req, res) => {
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  });
}

const repoPart = /^[A-Za-z0-9._-]+$/;
const ownerPart = /^[A-Za-z0-9-]+$/;
const ALLOWED_STATUS = new Set(["", "todo", "installed", "keep", "archive"]);

const apiHeaders = () => ({
  Accept: "application/vnd.github+json",
  "User-Agent": "repo-notebook-local-app",
  ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
});

const safeName = (value) => value.replace(/[^A-Za-z0-9._-]/g, "-");
// npm is op Windows een .cmd-shim zonder .exe: spawn met shell:false vindt
// "npm" dan niet (ENOENT). npm_execpath bestaat alleen als de app zelf via
// `npm run` gestart is; de verpakte exe moet npm-cli.js dus zelf op PATH
// zoeken en direct onder node draaien.
let npmCliCache;
const resolveNpmCli = () => {
  if (npmCliCache !== undefined) return npmCliCache;
  npmCliCache = null;
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const nodeDir = dirs.find((dir) => existsSync(path.join(dir, "node.exe")));
  for (const dir of nodeDir ? [nodeDir, ...dirs] : dirs) {
    const cli = path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(cli)) {
      npmCliCache = { node: nodeDir ? path.join(nodeDir, "node.exe") : process.execPath, cli };
      break;
    }
  }
  return npmCliCache;
};

// De Electron-schil draait de server met NODE_ENV=production,
// ELECTRON_RUN_AS_NODE=1 en PORT=<serverpoort>. Repo-kinderen mogen die
// niet erven: npm slaat met NODE_ENV=production alle devDependencies over
// (vite ontbreekt dan), dev-servers starten "in productie" en een geërfde
// PORT laat een repo op de poort van Repo Notebook zelf proberen draaien.
const childEnv = () => {
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.PORT;
  delete env.HOST;
  return env;
};

const commandSpec = (cmd, args) => {
  const env = childEnv();
  if (cmd === "pnpm" && process.platform === "win32") {
    const dirs = (process.env.PATH || "").split(path.delimiter).filter(dir => path.isAbsolute(dir));
    for (const dir of dirs) {
      const exe = path.join(dir, "pnpm.exe");
      if (existsSync(exe)) return { cmd: exe, args, env };
      const cli = ["pnpm/bin/pnpm.mjs", "pnpm/bin/pnpm.cjs", "corepack/dist/pnpm.js"]
        .map(file => path.join(dir, "node_modules", file)).find(file => existsSync(file));
      if (cli) {
        const node = dirs.map(dir => path.join(dir, "node.exe")).find(file => existsSync(file));
        if (!node) throw new Error("Node.js ontbreekt op PATH voor pnpm.");
        return { cmd: node, args: [cli, ...args], env };
      }
    }
    throw new Error("Dit project gebruikt pnpm, maar Repo Notebook vindt pnpm niet op PATH.");
  }
  // yarn staat zelden op PATH (en corepack zit niet meer in Node 25+). Via
  // `npm exec` draait een vaste yarn 1; die zet zelf een yarn-shim op PATH
  // voor scripts die intern weer "yarn …" aanroepen, en volgt een yarnPath
  // uit .yarnrc(.yml) voor Berry-repos.
  if (cmd === "yarn") {
    return commandSpec("npm", ["exec", "--yes", "--package=yarn@1.22.22", "--", "yarn", ...args]);
  }
  if (cmd === "npm") {
    if (process.env.npm_execpath) {
      // process.execPath kan Electron zijn; enkel dat kind heeft de vlag
      // nodig om als kale node te draaien.
      env.ELECTRON_RUN_AS_NODE = "1";
      return { cmd: process.execPath, args: [process.env.npm_execpath, ...args], env };
    }
    if (process.platform === "win32") {
      const npm = resolveNpmCli();
      if (npm) {
        if (npm.node === process.execPath) env.ELECTRON_RUN_AS_NODE = "1";
        return { cmd: npm.node, args: [npm.cli, ...args], env };
      }
    }
  }
  return { cmd, args, env };
};

const assertRepo = (owner, repo) => {
  if (!ownerPart.test(owner) || !repoPart.test(repo)) throw new Error("Invalid GitHub repository name.");
};

const ensureData = async () => {
  await fs.mkdir(clonesDir, { recursive: true });
  await fs.mkdir(runsDir, { recursive: true });
  try {
    await fs.access(storePath);
  } catch {
    await fs.writeFile(storePath, JSON.stringify({ repos: [] }, null, 2));
  }
};

const readStore = async () => {
  await ensureData();
  try {
    const data = JSON.parse(await fs.readFile(storePath, "utf8"));
    return { repos: Array.isArray(data.repos) ? data.repos : [] };
  } catch {
    // Primary store unreadable — fall back to the rolling backup rather than
    // returning an empty list, which a later write would persist and wipe the store.
    try {
      const backup = JSON.parse(await fs.readFile(`${storePath}.bak`, "utf8"));
      if (Array.isArray(backup.repos)) return { repos: backup.repos };
    } catch {
      /* no usable backup */
    }
    throw new Error("notebook.json is unreadable and no valid backup exists — refusing to overwrite the store.");
  }
};

// Serialize writes within this process and make each write atomic (temp file +
// rename) with a rolling .bak. A crash mid-write can no longer truncate
// notebook.json, and a recoverable copy is always kept. The app and the MCP
// server are separate processes sharing this file; atomic rename means it is
// always a complete valid file — worst case a rare simultaneous write is
// last-writer-wins, never corrupt.
let writeLock = Promise.resolve();
const writeStore = (store) =>
  (writeLock = writeLock.catch(() => {}).then(async () => {
    await ensureData();
    const payload = `${JSON.stringify(store, null, 2)}\n`;
    const tmp = `${storePath}.tmp-${process.pid}`;
    await fs.writeFile(tmp, payload);
    try {
      await fs.copyFile(storePath, `${storePath}.bak`);
    } catch {
      /* first write — nothing to back up yet */
    }
    await fs.rename(tmp, storePath);
  }));

const parseRepo = (input) => {
  const raw = String(input || "").trim();
  const urlish = raw.includes("://") ? raw : `https://github.com/${raw}`;
  let parsed;
  try {
    parsed = new URL(urlish);
  } catch {
    throw new Error("Paste a valid GitHub repository URL.");
  }

  if (parsed.hostname.replace(/^www\./, "").toLowerCase() !== "github.com") {
    throw new Error("Only github.com repository URLs are supported.");
  }

  const [owner, repoRaw] = parsed.pathname.split("/").filter(Boolean);
  const repo = repoRaw?.replace(/\.git$/i, "");
  if (!owner || !repo) throw new Error("The URL must include an owner and repository name.");
  assertRepo(owner, repo);
  return { owner, repo };
};

const gh = async (url, options = {}) => {
  const res = await fetch(url, { ...options, headers: { ...apiHeaders(), ...options.headers } });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`GitHub request failed (${res.status}). ${detail.slice(0, 180)}`);
  }
  return res.json();
};

const isoDaysAgo = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

const normalizeTrending = (repo) => ({
  id: repo.full_name.toLowerCase(),
  owner: repo.owner?.login || repo.full_name.split("/")[0],
  name: repo.name,
  fullName: repo.full_name,
  description: repo.description || "",
  htmlUrl: repo.html_url,
  cloneUrl: repo.clone_url,
  language: repo.language || "",
  topics: Array.isArray(repo.topics) ? repo.topics : [],
  stars: repo.stargazers_count || 0,
  forks: repo.forks_count || 0,
  archived: repo.archived === true,
  updatedAt: repo.updated_at,
  createdAt: repo.created_at
});

const searchRepos = async (query, perPage = 10) => {
  const data = await gh(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${perPage}`);
  return Array.isArray(data.items) ? data.items : [];
};

const trendingRepos = async () => {
  if (trendingCache.repos.length && Date.now() - Date.parse(trendingCache.fetchedAt) < 600000) return trendingCache;

  let repos = await searchRepos(`created:>${isoDaysAgo(14)} stars:>20`).catch(() => []);
  if (!repos.length) repos = await searchRepos(`pushed:>${isoDaysAgo(7)} stars:>1000`);
  trendingCache = { fetchedAt: new Date().toISOString(), repos: repos.slice(0, 10).map(normalizeTrending) };
  return trendingCache;
};

// Build a stored record from a GitHub repo object. Used both by the full
// fetch (with files + readme) and by lighter bulk paths (stars import) that
// only have the metadata and skip the extra per-repo API calls.
const recordFromMeta = (meta, { savedAt, files = [], readme = "" } = {}) => ({
  id: meta.full_name.toLowerCase(),
  owner: meta.owner?.login || meta.full_name.split("/")[0],
  name: meta.name,
  fullName: meta.full_name,
  description: meta.description || "",
  htmlUrl: meta.html_url,
  cloneUrl: meta.clone_url,
  sshUrl: meta.ssh_url,
  homepage: meta.homepage || "",
  visibility: meta.private ? "Private" : "Public",
  defaultBranch: meta.default_branch || "main",
  language: meta.language || "",
  topics: Array.isArray(meta.topics) ? meta.topics : [],
  license: meta.license?.spdx_id || meta.license?.name || "",
  stars: meta.stargazers_count || 0,
  forks: meta.forks_count || 0,
  watchers: meta.subscribers_count || 0,
  openIssues: meta.open_issues_count || 0,
  archived: meta.archived === true,
  updatedAt: meta.updated_at,
  pushedAt: meta.pushed_at,
  savedAt: savedAt || new Date().toISOString(),
  fetchedAt: new Date().toISOString(),
  files: files.slice(0, 30).map((item) => ({
    name: item.name,
    path: item.path,
    type: item.type,
    size: item.size || 0,
    htmlUrl: item.html_url
  })),
  readme
});

const fetchRepo = async (owner, repo, savedAt) => {
  assertRepo(owner, repo);
  const meta = await gh(`https://api.github.com/repos/${owner}/${repo}`);
  const branch = meta.default_branch || "main";
  const files = await gh(`https://api.github.com/repos/${owner}/${repo}/contents?ref=${encodeURIComponent(branch)}`)
    .then((items) => (Array.isArray(items) ? items : []))
    .catch(() => []);
  const readme = await gh(`https://api.github.com/repos/${owner}/${repo}/readme?ref=${encodeURIComponent(branch)}`)
    .then((data) => (data.content ? Buffer.from(data.content, "base64").toString("utf8") : ""))
    .catch(() => "");
  return recordFromMeta(meta, { savedAt, files, readme });
};

const findRepo = (store, owner, repo) =>
  store.repos.find((item) => item.owner.toLowerCase() === owner.toLowerCase() && item.name.toLowerCase() === repo.toLowerCase());

const upsertRepo = async (repo) => {
  const store = await readStore();
  const i = store.repos.findIndex((item) => item.id === repo.id);
  const existed = i >= 0;
  store.repos = existed
    ? store.repos.map((item, idx) => (idx === i ? { ...item, ...repo, savedAt: item.savedAt } : item))
    : [...store.repos, repo];
  await writeStore(store);
  return { repo: store.repos.find((item) => item.id === repo.id), existed };
};

const patchRepo = async (repo, patch) => {
  const store = await readStore();
  let next;
  store.repos = store.repos.map((item) => {
    if (item.id !== repo.id) return item;
    next = { ...item, ...patch };
    return next;
  });
  await writeStore(store);
  return next;
};

const cloneTarget = (repo) => {
  const target = path.resolve(clonesDir, safeName(repo.owner), safeName(repo.name));
  const rootWithSep = `${path.resolve(clonesDir)}${path.sep}`;
  if (target !== path.resolve(clonesDir) && target.startsWith(rootWithSep)) return target;
  throw new Error("Clone path escaped the app data directory.");
};

const fileExists = (target) => fs.access(target).then(() => true).catch(() => false);

const logPath = (repo) => path.join(runsDir, `${safeName(repo.owner)}-${safeName(repo.name)}.log`);

const tailLog = async (repo) => {
  try {
    const text = await fs.readFile(logPath(repo), "utf8");
    return text.slice(-9000);
  } catch {
    return "";
  }
};

const readText = (file) => fs.readFile(file, "utf8").catch(() => "");

// Welke Pythons staan er? Via de Windows py-launcher; kort gecachet omdat
// runtimeFor bij elke UI-refresh detectRuntime aanroept.
let pyLauncherCache = { at: 0, list: [] };
const installedPythons = async () => {
  if (process.platform !== "win32") return [];
  if (Date.now() - pyLauncherCache.at < 60000) return pyLauncherCache.list;
  const result = await runQuick("py", ["-0p"], 6000);
  pyLauncherCache = { at: Date.now(), list: result.ok ? parsePyLauncher(result.out) : [] };
  return pyLauncherCache.list;
};

const pythonSpecFor = async (target) => requiresPythonFrom({
  pyproject: await readText(path.join(target, "pyproject.toml")),
  pythonVersionFile: await readText(path.join(target, ".python-version"))
});

// Zoek .go-bestanden met "package main" (max. 3 mappen diep).
const GO_SKIP = new Set([".git", "vendor", "node_modules", "testdata", "third_party", "examples", "example"]);
const findGoMainFiles = async (target) => {
  const found = [];
  const walk = async (rel, depth) => {
    let entries;
    try {
      entries = await fs.readdir(path.join(target, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < 3 && !GO_SKIP.has(entry.name) && !entry.name.startsWith(".")) await walk(relPath, depth + 1);
      } else if (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) {
        const head = (await readText(path.join(target, relPath))).slice(0, 4000);
        if (/^package\s+main\b/m.test(head)) found.push(relPath);
      }
    }
  };
  await walk("", 0);
  return found;
};

// Lokale toolchain-versie, zodat de AI niet uit een oude containerlog afleidt
// welke Go/Node er op de pc staat.
const TOOL_VERSION = { Go: ["go", ["version"]], Node: ["node", ["-v"]], Rust: ["cargo", ["--version"]] };
const runtimeFacts = async (target, commands) => {
  const lines = describeRuntime({
    commands,
    installed: commands?.type === "Python" ? await installedPythons() : [],
    venvVersion: venvVersionFrom(await readText(path.join(target, ".venv", "pyvenv.cfg")))
  });
  const tool = TOOL_VERSION[commands?.type];
  if (tool) {
    const result = await runQuick(tool[0], tool[1], 6000);
    lines.push(result.ok ? `Lokaal geïnstalleerd: ${result.out.trim().split(/\r?\n/)[0]}.` : `${tool[0]} staat niet op PATH van deze pc.`);
  }
  if (commands?.type === "Go") {
    const goMod = await readText(path.join(target, "go.mod"));
    const want = /^\s*go\s+([\d.]+)/m.exec(goMod)?.[1];
    if (want) lines.push(`go.mod vraagt Go ${want}; nieuwere lokale Go is prima (GOTOOLCHAIN haalt zo nodig zelf de juiste).`);
  }
  return lines;
};

const goPlan = async (target) => {
  const pkgPath = await goMainPackage(await findGoMainFiles(target), path.basename(target));
  const runArgs = ["run", pkgPath || "."];
  return {
    type: "Go",
    install: { cmd: "go", args: ["mod", "download"], label: "go mod download" },
    start: pkgPath ? { cmd: "go", args: runArgs, label: `go ${runArgs.join(" ")}` } : null,
    startReason: pkgPath ? "" : "Geen Go main-package gevonden (geen main.go in de root of onder cmd/).",
    goPackage: pkgPath || "."
  };
};

const detectRuntime = async (target, windows = process.platform === "win32") => {
  const pkgPath = path.join(target, "package.json");
  const hasGoMod = await fileExists(path.join(target, "go.mod"));
  if (await fileExists(pkgPath)) {
    const plan = await packageRuntime(pkgPath, async pkg => ({
      pkg,
      plan: nodePlan(
        pkg,
        !pkg.packageManager && await fileExists(path.join(target, "pnpm-lock.yaml")),
        windows,
        !pkg.packageManager && await fileExists(path.join(target, "yarn.lock"))
      )
    }));
    if (!plan.pkg) return plan;
    // Go-app met een losse package.json ernaast (SDK-generator, tooling):
    // dan is Go de echte runtime.
    if (hasGoMod && packageJsonIsSidecar(plan.pkg)) {
      const go = await goPlan(target);
      if (go.start) return go;
    }
    return plan.plan;
  }

  // Python installs go into a venv inside the clone — never the global
  // site-packages, so a repo can't pollute or break the system Python.
  const venvPy = process.platform === "win32"
    ? path.join(target, ".venv", "Scripts", "python.exe")
    : path.join(target, ".venv", "bin", "python");
  const pythonPlan = async (installArgs, installLabel) => {
    const spec = await pythonSpecFor(target);
    const venvVersion = venvVersionFrom(await readText(path.join(target, ".venv", "pyvenv.cfg")));
    const venvOk = (await fileExists(venvPy)) && (!venvVersion || satisfiesPython(venvVersion, spec));
    const picked = pickPython(await installedPythons(), spec);
    // Een bestaande venv met de verkeerde Python (bv. 3.11 terwijl de repo
    // >=3.12 eist) wordt met --clear opnieuw opgebouwd; die map is van ons.
    const venvArgs = ["-m", "venv", ...(venvVersion && !venvOk ? ["--clear"] : []), ".venv"];
    const creator = picked
      ? { cmd: "py", args: [`-${picked.tag}`, ...venvArgs], label: `py -${picked.tag} ${venvArgs.join(" ")}` }
      : { cmd: process.platform === "win32" ? "python" : "python3", args: venvArgs, label: `python ${venvArgs.join(" ")}` };
    const steps = [];
    if (!venvOk) steps.push(creator);
    steps.push({ cmd: venvPy, args: ["-m", "pip", "install", ...installArgs], label: `(.venv) pip install ${installLabel}` });
    const why = spec ? ` (repo vraagt Python ${spec})` : "";
    return {
      hasVenv: venvOk,
      spec,
      install: {
        steps,
        label: venvOk
          ? `(.venv) pip install ${installLabel}`
          : `venv aanmaken met ${picked ? `Python ${picked.tag}` : "python"}${why} + pip install ${installLabel}`
      },
      warning: spec && !picked && process.platform === "win32"
        ? `Deze repo vraagt Python ${spec}, maar die versie staat niet op deze pc (py -0p). Installeer ze eerst.`
        : ""
    };
  };

  if (await fileExists(path.join(target, "requirements.txt"))) {
    const pyEntry = await fileExists(path.join(target, "main.py"))
      ? "main.py"
      : await fileExists(path.join(target, "app.py"))
        ? "app.py"
        : await fileExists(path.join(target, "server.py"))
          ? "server.py"
          : "";
    const plan = await pythonPlan(["-r", "requirements.txt"], "-r requirements.txt");
    return {
      type: "Python",
      install: plan.install,
      installBlocked: plan.warning,
      pythonSpec: plan.spec,
      start: pyEntry
        ? plan.hasVenv
          ? { cmd: venvPy, args: [pyEntry], label: `(.venv) python ${pyEntry}` }
          : { cmd: "python", args: [pyEntry], label: `python ${pyEntry}` }
        : null
    };
  }

  if (await fileExists(path.join(target, "pyproject.toml"))) {
    const plan = await pythonPlan(["-e", "."], "-e .");
    return {
      type: "Python",
      install: plan.install,
      installBlocked: plan.warning,
      pythonSpec: plan.spec,
      start: null
    };
  }

  if (await fileExists(path.join(target, "Cargo.toml"))) {
    return {
      type: "Rust",
      install: { cmd: "cargo", args: ["build"], label: "cargo build" },
      start: { cmd: "cargo", args: ["run"], label: "cargo run" }
    };
  }

  if (hasGoMod) return goPlan(target);

  if (
    (await fileExists(path.join(target, "docker-compose.yml"))) ||
    (await fileExists(path.join(target, "docker-compose.yaml"))) ||
    (await fileExists(path.join(target, "compose.yaml")))
  ) {
    return {
      type: "Docker Compose",
      install: null,
      start: { cmd: "docker", args: ["compose", "up"], label: "docker compose up" }
    };
  }

  if (await fileExists(path.join(target, "Makefile"))) {
    return {
      type: "Make",
      install: null,
      start: { cmd: "make", args: [], label: "make" }
    };
  }

  return { type: "Onbekend", install: null, start: null };
};

const runtimeFor = async (repo) => {
  const target = cloneTarget(repo);
  if (!(await fileExists(target))) return { cloned: false, running: false, log: "" };
  const run = running.get(repo.id);
  return {
    cloned: true,
    localPath: target,
    commands: await detectRuntime(target),
    installStatus: repo.installStatus || "",
    installedAt: repo.installedAt || "",
    running: Boolean(run),
    pid: run?.child.pid || null,
    startedAt: run?.startedAt || "",
    url: run?.url || "",
    mode: run?.mode || "",
    log: await tailLog(repo)
  };
};

const runGit = (args, cwd = root, timeoutMs = 300000) =>
  new Promise((resolve, reject) => {
    // Nooit om credentials vragen: een fetch op een verwijderde/private repo
    // moet snel falen, niet blijven hangen op een onzichtbare prompt.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", GIT_ASKPASS: "" };
    const child = spawn("git", args, { cwd, shell: false, env });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`git timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve({ out, err }) : reject(new Error((err || out || `git exited with ${code}`).slice(0, 1200)));
    });
  });

const appendLog = async (repo, text) => {
  await fs.mkdir(runsDir, { recursive: true });
  await fs.appendFile(logPath(repo), text);
};

// Fouten-logboek: een mislukte install/start/run blijft op het record staan
// tot een volgende poging slaagt, zodat de UI en /api/problems ze kunnen
// tonen zonder in losse logbestanden te spitten.
const noteFailure = async (repo, op, message) => {
  try {
    await patchRepo(repo, { lastError: { at: new Date().toISOString(), op, message: String(message || "").slice(0, 600) } });
  } catch {}
};

const runCommand = async (repo, target, command, timeoutMs = 900000) => {
  await appendLog(repo, `\n\n$ ${command.label}\n`);
  return new Promise((resolve, reject) => {
    const spec = commandSpec(command.cmd, command.args);
    let child;
    try {
      child = spawn(spec.cmd, spec.args, { cwd: target, shell: false, env: spec.env });
    } catch (error) {
      reject(error);
      return;
    }
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command.label} timed out.`));
    }, timeoutMs);

    child.stdout.on("data", async (chunk) => {
      const text = chunk.toString();
      out += text;
      await appendLog(repo, text);
    });
    child.stderr.on("data", async (chunk) => {
      const text = chunk.toString();
      err += text;
      await appendLog(repo, text);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve({ out, err }) : reject(new Error((err || out || `${command.label} exited with ${code}`).slice(0, 1400)));
    });
  });
};

const startCommand = async (repo, target, command, opts = {}) => {
  await appendLog(repo, `\n\n$ ${command.label}\n`);
  const spec = commandSpec(command.cmd, command.args);
  let child;
  try {
    child = spawn(spec.cmd, spec.args, { cwd: target, shell: false, env: spec.env });
  } catch (error) {
    await appendLog(repo, `\n[start error] ${error.message}\n`);
    throw error;
  }
  const startedAt = new Date().toISOString();
  const entry = { child, startedAt, command, url: "", mode: opts.mode || "", containerName: opts.containerName || "" };
  running.set(repo.id, entry);

  // Sniff the child's output for the dev-server URL so the UI can offer
  // "Open in browser" without you hunting for the port. The port is also
  // remembered on the repo record so the port guard can warn next time.
  const detectUrl = (text) => {
    if (entry.url) return;
    const match = text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?[^\s"'`)]*/i);
    if (!match) return;
    entry.url = match[0].replace("0.0.0.0", "localhost");
    try {
      const parsed = new URL(entry.url);
      entry.port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    } catch {
      entry.port = "";
    }
    patchRepo(repo, { lastUrl: entry.url, lastPort: entry.port }).catch(() => {});
  };
  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    detectUrl(text);
    appendLog(repo, text);
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    detectUrl(text);
    appendLog(repo, text);
  });
  child.on("error", (error) => {
    entry.failed = true;
    appendLog(repo, `\n[start error] ${error.message}\n`);
    noteFailure(repo, "start", error.message);
  });
  child.on("close", async (code) => {
    running.delete(repo.id);
    await appendLog(repo, `\n[process exited with ${code}]\n`);
    if (code !== 0 && code !== null && !entry.stopping && !entry.failed) {
      await noteFailure(repo, "run", `${command.label} stopte met code ${code}.`);
    }
  });

  return { pid: child.pid, startedAt };
};

// --- Embedded terminal per clone ------------------------------------------
// One persistent shell per repo, rooted in its clone folder. Output is kept in
// memory (capped) and polled by the UI; input is plain lines to the shell's
// stdin. Commands run with the same trust as install/start: your own machine,
// your own choice. Only reachable through the localhost guard.
const TERMINAL_MAX_OUTPUT = 200000;
const TERMINAL_KEEP_OUTPUT = 160000;

const terminalShell = () => {
  if (process.platform === "win32") {
    const pwsh = process.env.RN_TERMINAL_SHELL || "powershell.exe";
    return { cmd: pwsh, args: ["-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"] };
  }
  const cmd = process.env.RN_TERMINAL_SHELL || process.env.SHELL || "/bin/bash";
  return { cmd, args: cmd.endsWith("bash") ? ["--noprofile", "--norc"] : [] };
};

const terminalSnapshot = (repo) => {
  const session = terminalSessions.get(repo.id);
  return {
    running: Boolean(session?.running),
    pid: session?.child.pid || null,
    startedAt: session?.startedAt || "",
    updatedAt: session?.updatedAt || "",
    output: session?.output || "",
    shell: session?.shell || "",
    cwd: session?.cwd || ""
  };
};

const appendTerminalOutput = (session, chunk) => {
  session.output += chunk.toString();
  if (session.output.length > TERMINAL_MAX_OUTPUT) session.output = session.output.slice(-TERMINAL_KEEP_OUTPUT);
  session.updatedAt = new Date().toISOString();
};

const startTerminalSession = async (repo, target) => {
  const existing = terminalSessions.get(repo.id);
  if (existing?.running) return existing;

  const shell = terminalShell();
  const child = spawn(shell.cmd, shell.args, {
    cwd: target,
    shell: false,
    windowsHide: true,
    env: { ...process.env, TERM: process.env.TERM || "xterm-256color", GIT_TERMINAL_PROMPT: "0" }
  });
  const session = {
    child,
    running: true,
    shell: path.basename(shell.cmd),
    cwd: target,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    output: `Repo Notebook terminal\nWerkmap: ${target}\nShell: ${path.basename(shell.cmd)}\n\n`
  };
  terminalSessions.set(repo.id, session);
  child.stdout.on("data", (chunk) => appendTerminalOutput(session, chunk));
  child.stderr.on("data", (chunk) => appendTerminalOutput(session, chunk));
  child.on("error", (error) => {
    appendTerminalOutput(session, `\n[terminalfout] ${error.message}\n`);
    session.running = false;
  });
  child.on("close", (code) => {
    appendTerminalOutput(session, `\n[terminal afgesloten met code ${code}]\n`);
    session.running = false;
  });

  if (process.platform === "win32") {
    child.stdin.write("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $OutputEncoding = [System.Text.UTF8Encoding]::new()\n");
  }
  return session;
};

const stopTerminalSession = (repo) => {
  const session = terminalSessions.get(repo.id);
  if (!session) return;
  if (session.running) {
    if (process.platform === "win32") {
      spawn("taskkill.exe", ["/PID", String(session.child.pid), "/T", "/F"], { shell: false, windowsHide: true });
    } else {
      session.child.kill("SIGTERM");
    }
  }
  session.running = false;
};

const stopAllTerminals = () => {
  for (const [id] of terminalSessions) stopTerminalSession({ id });
};

const openPath = (target) => {
  const opener = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [target], { detached: true, shell: false, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
};

app.get("/api/notebook", async (_req, res) => {
  res.json(await readStore());
});

// --- Knowledge graph over the saved repos. Recomputed only when a repo is
// added/removed/refreshed or its category changes (readme tokenizing is the
// expensive part, so key the cache on exactly what feeds the graph). ---
// key starts null (not "") so an empty store — whose real key is "" — still
// differs from the initial state and gets built instead of returning null.
let graphCache = { key: null, graph: null };
app.get("/api/graph", async (_req, res) => {
  try {
    const store = await readStore();
    const key = store.repos.map((r) => `${r.id}|${r.fetchedAt}|${r.category || ""}`).join(";");
    if (graphCache.key !== key) {
      graphCache = { key, graph: buildGraph(store.repos) };
    }
    res.json(graphCache.graph);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get("/api/trending", async (_req, res) => {
  try {
    res.json(await trendingRepos());
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Personal suggestions for the map: GitHub-search candidates scored
// against the shelf (status-weighted taste) by the same explainable engine as
// the graph. Cached: unauthenticated GitHub search allows 10 requests/minute
// and one refresh burns ~5. ---
let suggestionsCache = { key: null, fetchedAt: "", data: null };
const SUGGESTIONS_TTL_MS = 30 * 60 * 1000;

app.get("/api/suggestions", async (req, res) => {
  try {
    const store = await readStore();
    if (store.repos.length < 3) {
      return res.json({
        generatedAt: new Date().toISOString(),
        suggestions: [],
        note: "Bewaar eerst een paar repos — dan kent de kaart je smaak."
      });
    }
    const key = store.repos.map((repo) => `${repo.id}|${repo.status || ""}|${repo.category || ""}`).join(";");
    const cacheFresh =
      suggestionsCache.data &&
      suggestionsCache.key === key &&
      Date.now() - Date.parse(suggestionsCache.fetchedAt) < SUGGESTIONS_TTL_MS;
    if (cacheFresh && req.query.refresh === undefined) return res.json(suggestionsCache.data);

    const queries = tasteQueries(store.repos);
    const results = await Promise.all(queries.map((query) => searchRepos(query, 20).catch(() => [])));
    const candidates = results.flat().map(normalizeTrending);

    // Cluster of each shelf repo from the same cached graph as the map, so a
    // suggestion node lands next to the cluster of its strongest link.
    const graphKey = store.repos.map((r) => `${r.id}|${r.fetchedAt}|${r.category || ""}`).join(";");
    if (graphCache.key !== graphKey) graphCache = { key: graphKey, graph: buildGraph(store.repos) };
    const clusterOf = new Map(graphCache.graph.nodes.map((node) => [node.id, node.cluster]));

    const suggestions = buildSuggestions(store.repos, candidates, { clusterOf });
    const data = { generatedAt: new Date().toISOString(), queries, suggestions };
    suggestionsCache = { key, fetchedAt: data.generatedAt, data };
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook", async (req, res) => {
  try {
    const { owner, repo } = parseRepo(req.body?.url);
    const { repo: saved, existed } = await upsertRepo(await fetchRepo(owner, repo));
    res.json({ repo: saved, existed });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/refresh", async (req, res) => {
  try {
    const store = await readStore();
    const existing = findRepo(store, req.params.owner, req.params.repo);
    if (!existing) return res.status(404).json({ error: "Repository is not saved yet." });
    const { repo } = await upsertRepo(await fetchRepo(existing.owner, existing.name, existing.savedAt));
    res.json({ repo });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/meta", async (req, res) => {
  try {
    const store = await readStore();
    const existing = findRepo(store, req.params.owner, req.params.repo);
    if (!existing) return res.status(404).json({ error: "Repository is not saved yet." });

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const patch = {};
    if (typeof body.category === "string") patch.category = body.category.trim().slice(0, 60);
    if (typeof body.note === "string") patch.note = body.note.slice(0, 2000);
    if (typeof body.status === "string") {
      if (!ALLOWED_STATUS.has(body.status)) return res.status(400).json({ error: "Invalid status." });
      patch.status = body.status;
    }
    if (typeof body.containerMode === "boolean") patch.containerMode = body.containerMode;
    if (typeof body.containerGpu === "boolean") patch.containerGpu = body.containerGpu;
    if (typeof body.containerPort === "string") {
      const port = body.containerPort.trim();
      if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
        return res.status(400).json({ error: "Ongeldige poort." });
      }
      patch.containerPort = port;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: "No category, status or note provided." });

    const updated = await patchRepo(existing, patch);
    res.json({ repo: updated });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete("/api/notebook/:owner/:repo", async (req, res) => {
  const store = await readStore();
  const repos = store.repos.filter(
    (item) => !(item.owner.toLowerCase() === req.params.owner.toLowerCase() && item.name.toLowerCase() === req.params.repo.toLowerCase())
  );
  await writeStore({ repos });
  res.json({ repos });
});

app.post("/api/notebook/:owner/:repo/clone", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });

    const target = cloneTarget(repo);
    try {
      await fs.access(target);
      const updated = await patchRepo(repo, { cloneStatus: "exists", localPath: target, clonedAt: repo.clonedAt || new Date().toISOString() });
      return res.json({ status: "exists", path: target, repo: updated });
    } catch {
      await fs.mkdir(path.dirname(target), { recursive: true });
    }

    await runGit(["clone", req.body?.method === "ssh" ? repo.sshUrl : repo.cloneUrl, target]);
    const updated = await patchRepo(repo, { cloneStatus: "cloned", localPath: target, clonedAt: new Date().toISOString() });
    res.json({ status: "cloned", path: target, repo: updated });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/open-local", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });

    const target = cloneTarget(repo);
    try {
      await fs.access(target);
    } catch {
      return res.status(404).json({ error: "Repository is not cloned yet." });
    }

    openPath(target);
    res.json({ status: "opened", path: target });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Docker: containermodus per repo. Docker Desktop wordt on-demand
// gestart (Thomas houdt hem bewust uit voor RAM) en kan vanuit de app weer
// afgesloten worden zodra er geen rn-containers meer draaien. ---
const DOCKER_DESKTOP_EXE = "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe";
const CONTAINER_IMAGES = { Node: "node:22", Python: "python:3.12", Go: "golang:1.23", Rust: "rust:1" };

const containerName = (repo) => `rn-${safeName(repo.owner)}-${safeName(repo.name)}`.toLowerCase();

const runQuick = (cmd, args, timeoutMs = 10000) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { shell: false });
    } catch {
      return resolve({ ok: false, out: "" });
    }
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ ok: false, out });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (out += chunk.toString()));
    child.stderr.on("data", (chunk) => (out += chunk.toString()));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, out });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out });
    });
  });

const dockerStatus = async () => {
  const version = await runQuick("docker", ["--version"], 6000);
  if (!version.ok) return { installed: false, running: false };
  const info = await runQuick("docker", ["info", "--format", "{{.ServerVersion}}"], 6000);
  return { installed: true, running: info.ok && Boolean(info.out.trim()), version: info.ok ? info.out.trim() : "" };
};

const runningContainers = () =>
  [...running.values()].filter((entry) => entry.mode === "container").length;

app.get("/api/docker", async (_req, res) => res.json(await dockerStatus()));

app.post("/api/docker/start", async (_req, res) => {
  try {
    const status = await dockerStatus();
    if (!status.installed) return res.status(400).json({ error: "Docker Desktop is niet geïnstalleerd." });
    if (status.running) return res.json({ ...status, started: false });

    const child = spawn(DOCKER_DESKTOP_EXE, [], { detached: true, shell: false, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    // Poll tot de daemon antwoordt (image-engine opstarten duurt 20-60s).
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const check = await dockerStatus();
      if (check.running) return res.json({ ...check, started: true });
    }
    res.status(400).json({ error: "Docker-daemon kwam niet online binnen 90s. Kijk of Docker Desktop opstart." });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/docker/stop", async (_req, res) => {
  try {
    if (runningContainers() > 0) {
      return res.status(400).json({ error: "Er draaien nog containers vanuit Repo Notebook — stop die eerst." });
    }
    spawn("taskkill.exe", ["/IM", "Docker Desktop.exe", "/F"], { shell: false }).on("error", () => {});
    // WSL-backend meteen afbouwen, anders blijft de RAM bezet.
    setTimeout(() => {
      spawn("wsl.exe", ["--terminate", "docker-desktop"], { shell: false }).on("error", () => {});
    }, 2000);
    res.json({ stopped: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Bouw het docker-run-plan voor een repo: install + start gebeuren BINNEN de
// container (install is het echte risicomoment). Named volumes houden
// node_modules/pip-cache gescheiden van de host én versnellen herstarts.
const containerPlan = async (repo, target) => {
  const commands = await detectRuntime(target, false);
  if (commands.type === "Docker Compose") {
    return { command: { cmd: "docker", args: ["compose", "up"], label: "docker compose up" } };
  }
  let image = CONTAINER_IMAGES[commands.type];
  if (!image) return { error: `Containermodus ondersteunt nog geen ${commands.type}-repos.` };
  // Image volgt wat de repo vraagt i.p.v. een vaste versie (golang:1.23
  // faalde op go.mod "go 1.26").
  if (commands.type === "Go") image = goImageFor(await readText(path.join(target, "go.mod")));
  if (commands.type === "Python") image = pythonImageFor(commands.pythonSpec);

  const name = containerName(repo);
  const port = String(repo.containerPort || repo.lastPort || "").trim();
  const inner = [];
  if (commands.type === "Node") {
    if (!commands.start) return { error: "Geen startcommando gedetecteerd." };
    const prefix = ["pnpm", "yarn"].includes(commands.install.cmd) ? "corepack " : "";
    inner.push(prefix + commands.install.label, prefix + commands.start.label);
  } else if (commands.type === "Python") {
    const hasReq = await fileExists(path.join(target, "requirements.txt"));
    inner.push(hasReq ? "pip install -r requirements.txt" : "pip install -e .");
    const entry = commands.start?.args?.[commands.start.args.length - 1];
    if (!entry || !/\.py$/.test(entry)) return { error: "Geen Python-startbestand (main/app/server.py) gevonden." };
    inner.push(`python ${entry}`);
  } else if (commands.type === "Go") {
    if (!commands.start) return { error: commands.startReason || "Geen Go main-package gevonden." };
    inner.push(`go run ${commands.goPackage}`);
  } else if (commands.type === "Rust") {
    inner.push("cargo run");
  }

  const args = ["run", "--rm", "--name", name, "-v", `${target}:/app`, "-w", "/app", "-e", "HOST=0.0.0.0"];
  if (commands.type === "Node") args.push("-v", `${name}-modules:/app/node_modules`);
  if (commands.type === "Python") args.push("-v", `${name}-pip:/root/.cache/pip`);
  if (/^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536) args.push("-p", `${port}:${port}`);
  if (repo.containerGpu) args.push("--gpus", "all");
  args.push(image, "sh", "-c", inner.join(" && "));
  return { command: { cmd: "docker", args, label: `docker run ${image} (${inner.join(" && ")})` }, name };
};

app.post("/api/notebook/:owner/:repo/start-container", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    if (running.has(repo.id)) return res.json({ status: "running", runtime: await runtimeFor(repo) });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Repository is not cloned yet." });

    const docker = await dockerStatus();
    if (!docker.installed) return res.status(400).json({ error: "Docker Desktop is niet geïnstalleerd." });
    if (!docker.running) return res.status(400).json({ error: "Docker draait niet.", needsDocker: true });

    const plan = await containerPlan(repo, target);
    if (plan.error) return res.status(400).json({ error: plan.error });

    // Restje van een vorige run met dezelfde naam opruimen (best effort).
    if (plan.name) await runQuick("docker", ["rm", "-f", plan.name], 8000);

    const started = await startCommand(repo, target, plan.command, { mode: "container", containerName: plan.name });
    const updated = await patchRepo(repo, { lastStartCommand: plan.command.label, lastStartedAt: started.startedAt });
    res.json({ status: "started", pid: started.pid, repo: updated, runtime: await runtimeFor(updated) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- .env per repo: lezen/schrijven in de clone-map, met .env.example als
// template. Pad ligt vast op <clone>/.env — geen traversal mogelijk. ---
const ENV_MAX_BYTES = 100000;
const ENV_EXAMPLE_NAMES = [".env.example", ".env.sample", ".env.template", "env.example"];

app.get("/api/notebook/:owner/:repo/env", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Repository is not cloned yet." });

    const content = await fs.readFile(path.join(target, ".env"), "utf8").catch(() => null);
    let example = null;
    for (const name of ENV_EXAMPLE_NAMES) {
      const text = await fs.readFile(path.join(target, name), "utf8").catch(() => null);
      if (text !== null) {
        example = { name, content: text.slice(0, ENV_MAX_BYTES) };
        break;
      }
    }
    res.json({ exists: content !== null, content: content || "", example });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/env", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Repository is not cloned yet." });

    const content = req.body?.content;
    if (typeof content !== "string") return res.status(400).json({ error: "content (string) is verplicht." });
    if (Buffer.byteLength(content, "utf8") > ENV_MAX_BYTES) return res.status(400).json({ error: ".env is te groot (max 100 KB)." });
    await fs.writeFile(path.join(target, ".env"), content, "utf8");
    res.json({ saved: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bulk overzicht voor de Snelstart-tab: alle clones, wat draait waar. ---
app.get("/api/runtimes", async (_req, res) => {
  try {
    const store = await readStore();
    const items = [];
    for (const repo of store.repos) {
      const target = cloneTarget(repo);
      if (!(await fileExists(target))) continue;
      const commands = await detectRuntime(target, !repo.containerMode && process.platform === "win32");
      const run = running.get(repo.id);
      items.push({
        id: repo.id,
        owner: repo.owner,
        name: repo.name,
        fullName: repo.fullName,
        language: repo.language || "",
        category: repo.category || "",
        status: repo.status || "",
        localPath: target,
        type: commands.type,
        canStart: Boolean(commands.start),
        startLabel: commands.start?.label || commands.startReason || "",
        installLabel: commands.install?.label || "",
        installStatus: repo.installStatus || "",
        installedAt: repo.installedAt || "",
        running: Boolean(run),
        pid: run?.child.pid || null,
        startedAt: run?.startedAt || "",
        url: run?.url || "",
        port: run?.port || "",
        mode: run?.mode || "",
        lastPort: repo.lastPort || "",
        lastUrl: repo.lastUrl || "",
        containerMode: Boolean(repo.containerMode),
        terminal: Boolean(terminalSessions.get(repo.id)?.running)
      });
    }
    items.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
    res.json({ items });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get("/api/notebook/:owner/:repo/runtime", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    res.json(await runtimeFor(repo));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get("/api/notebook/:owner/:repo/log", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    res.json({ log: await tailLog(repo) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Terminal endpoints ---
const terminalRepo = async (req, res) => {
  const store = await readStore();
  const repo = findRepo(store, req.params.owner, req.params.repo);
  if (!repo) {
    res.status(404).json({ error: "Repository is not saved yet." });
    return null;
  }
  const target = cloneTarget(repo); // guarded: cannot escape the data dir
  if (!(await fileExists(target))) {
    res.status(404).json({ error: "Repository is not cloned yet." });
    return null;
  }
  return { repo, target };
};

app.get("/api/notebook/:owner/:repo/terminal", async (req, res) => {
  try {
    const found = await terminalRepo(req, res);
    if (!found) return;
    res.json(terminalSnapshot(found.repo));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/terminal/start", async (req, res) => {
  try {
    const found = await terminalRepo(req, res);
    if (!found) return;
    await startTerminalSession(found.repo, found.target);
    res.json(terminalSnapshot(found.repo));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/terminal/input", async (req, res) => {
  try {
    const found = await terminalRepo(req, res);
    if (!found) return;
    const input = typeof req.body?.input === "string" ? req.body.input : "";
    if (!input.trim()) return res.status(400).json({ error: "Typ een commando." });
    if (input.length > 8000 || input.includes("\0")) return res.status(400).json({ error: "Terminal-invoer is ongeldig of te lang." });
    const session = await startTerminalSession(found.repo, found.target);
    if (!session.running) return res.status(409).json({ error: "De terminal is gestopt — open hem opnieuw." });
    appendTerminalOutput(session, `\n$ ${input}\n`);
    session.child.stdin.write(`${input}\n`);
    res.json(terminalSnapshot(found.repo));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/terminal/clear", async (req, res) => {
  try {
    const found = await terminalRepo(req, res);
    if (!found) return;
    const session = terminalSessions.get(found.repo.id);
    if (session) session.output = "";
    res.json(terminalSnapshot(found.repo));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/terminal/stop", async (req, res) => {
  try {
    const found = await terminalRepo(req, res);
    if (!found) return;
    stopTerminalSession(found.repo);
    res.json(terminalSnapshot(found.repo));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/install", async (req, res) => {
  let repo;
  try {
    const store = await readStore();
    repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Repository is not cloned yet." });

    const commands = await detectRuntime(target);
    if (!commands.install) return res.status(400).json({ error: commands.startReason || "No install command detected." });
    if (commands.installBlocked) throw new Error(commands.installBlocked);
    for (const step of commands.install.steps || [commands.install]) {
      await runCommand(repo, target, step);
    }
    const updated = await patchRepo(repo, { installStatus: "installed", installedAt: new Date().toISOString(), lastError: null });
    res.json({ status: "installed", repo: updated, runtime: await runtimeFor(updated) });
  } catch (error) {
    if (repo) await noteFailure(repo, "install", error.message);
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/start", async (req, res) => {
  let repo;
  try {
    const store = await readStore();
    repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    if (running.has(repo.id)) return res.json({ status: "running", runtime: await runtimeFor(repo) });

    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Repository is not cloned yet." });
    const commands = await detectRuntime(target);
    if (!commands.start) return res.status(400).json({ error: commands.startReason || "No start command detected." });

    // Port guard: warn (niet blokkeren) als een andere draaiende repo de
    // laatst bekende poort van deze repo al bezet.
    let portWarning = "";
    if (repo.lastPort) {
      for (const [otherId, run] of running) {
        if (otherId !== repo.id && run.port && run.port === repo.lastPort) {
          const other = store.repos.find((item) => item.id === otherId);
          portWarning = `Let op: poort ${repo.lastPort} is al in gebruik door ${other?.fullName || otherId} — deze start pakt mogelijk een andere poort of faalt.`;
        }
      }
    }

    const started = await startCommand(repo, target, commands.start);
    const updated = await patchRepo(repo, { lastStartCommand: commands.start.label, lastStartedAt: started.startedAt, lastError: null, lastDiagnosis: null, lastAutofix: null });
    res.json({ status: "started", pid: started.pid, portWarning, repo: updated, runtime: await runtimeFor(updated) });
  } catch (error) {
    if (repo) await noteFailure(repo, "start", error.message);
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/notebook/:owner/:repo/stop", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const run = running.get(repo.id);
    if (!run) return res.json({ status: "stopped", runtime: await runtimeFor(repo) });

    // Handmatige stop is geen fout: markeer vóór de kill zodat de
    // close-handler er geen lastError van maakt (taskkill geeft exit 1).
    run.stopping = true;
    // Container: de docker-client killen stopt de container niet — netjes
    // docker stop sturen (de --rm ruimt hem daarna zelf op).
    if (run.mode === "container" && run.containerName) {
      await runQuick("docker", ["stop", "-t", "5", run.containerName], 20000);
    }
    if (process.platform === "win32") {
      spawn("taskkill.exe", ["/PID", String(run.child.pid), "/T", "/F"], { shell: false });
    } else {
      run.child.kill("SIGTERM");
    }
    running.delete(repo.id);
    await appendLog(repo, "\n[stopped from Repo Notebook]\n");
    res.json({ status: "stopped", runtime: await runtimeFor(repo) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- AI provider: a local Ollama model by default (no tokens burned), or
// Anthropic / OpenAI when a key is set. Force one with RN_AI_PROVIDER, pick a
// model with RN_AI_MODEL. Auto-order prefers a running local Ollama. ---
const ollamaHost = () => {
  let raw = process.env.RN_OLLAMA_URL || process.env.OLLAMA_HOST || "127.0.0.1:11434";
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "http://127.0.0.1:11434";
  }
  // OLLAMA_HOST is the server *bind* address; a client cannot connect to
  // 0.0.0.0 / :: — those mean "all interfaces", so dial loopback instead.
  let hostname = url.hostname;
  if (hostname === "0.0.0.0" || hostname === "::" || hostname === "[::]") hostname = "127.0.0.1";
  return `${url.protocol}//${hostname}:${url.port || "11434"}`;
};

const ollamaModels = async () => {
  try {
    const res = await fetch(`${ollamaHost()}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.models) ? data.models.map((m) => m.name).filter(Boolean) : [];
  } catch {
    return null;
  }
};

// --- AI-keuzemenu: provider + model per provider + doorval, bewaard in de
// datamap zodat het een app-instelling is i.p.v. omgevingsvariabelen.
// Volgorde van voorrang: instelling in de app > RN_<PROVIDER>_MODEL >
// RN_AI_PROVIDER/RN_AI_MODEL (oud) > ingebouwde standaard. ---
const AI_PROVIDERS = ["ollama", "anthropic", "openai"];
const AI_DEFAULT_MODELS = { anthropic: "claude-opus-5-5", openai: "gpt-4o-mini" };
const aiSettingsPath = path.join(dataDir, "ai-settings.json");
const AI_SETTINGS_DEFAULT = { provider: "auto", fallback: true, models: { ollama: "", anthropic: "", openai: "" } };

const readAiSettings = async () => {
  try {
    const raw = JSON.parse(await fs.readFile(aiSettingsPath, "utf8"));
    return {
      provider: ["auto", ...AI_PROVIDERS].includes(raw.provider) ? raw.provider : "auto",
      fallback: raw.fallback !== false,
      models: Object.fromEntries(AI_PROVIDERS.map((p) => [p, typeof raw.models?.[p] === "string" ? raw.models[p] : ""]))
    };
  } catch {
    return structuredClone(AI_SETTINGS_DEFAULT);
  }
};

const writeAiSettings = async (input) => {
  const provider = ["auto", ...AI_PROVIDERS].includes(input?.provider) ? input.provider : "auto";
  const models = Object.fromEntries(
    AI_PROVIDERS.map((p) => {
      const value = String(input?.models?.[p] ?? "").trim();
      if (value.length > 200 || /[\s"'`<>]/.test(value)) throw new Error(`Ongeldige modelnaam voor ${p}.`);
      return [p, value];
    })
  );
  const settings = { provider, fallback: input?.fallback !== false, models };
  await fs.mkdir(dataDir, { recursive: true });
  const tmp = `${aiSettingsPath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(settings, null, 2));
  await fs.rename(tmp, aiSettingsPath);
  return settings;
};

const resolveAi = async () => {
  const [first] = await aiCandidates();
  if (first) return { provider: first.provider, available: true, models: first.models || [] };
  const settings = await readAiSettings();
  return { provider: settings.provider === "auto" ? "ollama" : settings.provider, available: false, models: [] };
};

// Model per provider: RN_OLLAMA_MODEL / RN_ANTHROPIC_MODEL / RN_OPENAI_MODEL.
// RN_AI_MODEL geldt enkel nog voor een geforceerde provider (RN_AI_PROVIDER),
// anders zou een doorval een Ollama-modelnaam naar OpenAI sturen.
const modelFor = (provider, settings) => {
  if (settings?.models?.[provider]) return settings.models[provider];
  const specific = process.env[`RN_${provider.toUpperCase()}_MODEL`];
  if (specific) return specific;
  const forced = (process.env.RN_AI_PROVIDER || "").toLowerCase();
  return forced === provider ? process.env.RN_AI_MODEL || "" : "";
};

const PAID_PROVIDERS = new Set(["anthropic", "openai"]);

// Beide API's sturen {error: {message}} terug; toon enkel die zin.
const apiErrorText = async (res) => {
  const raw = await res.text().catch(() => "");
  try {
    return String(JSON.parse(raw).error?.message || raw).slice(0, 160);
  } catch {
    return raw.slice(0, 160);
  }
};

const askOllama = async (prompt, opts, models, settings) => {
  // Prefer a genuinely local model over any ":cloud" entry (those can bill).
  const model = modelFor("ollama", settings) || models.find((m) => !/:cloud$/i.test(m)) || models[0] || "llama3.2";
  const res = await fetch(`${ollamaHost()}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      ...(opts.json ? { format: "json" } : {}),
      options: { temperature: opts.json ? 0.2 : 0.4 },
      messages: [{ role: "user", content: prompt }]
    }),
    signal: AbortSignal.timeout(180000)
  });
  if (!res.ok) throw new Error(`Ollama-fout (${res.status}). Model '${model}' beschikbaar?`);
  const data = await res.json();
  return { model, text: (data.message?.content || "").trim() };
};

const askAnthropic = async (prompt, opts, settings) => {
  // Huidige modellen denken altijd (adaptive): effort laag houden voor korte
  // antwoorden, en ruimte laten zodat het denken het antwoord niet afkapt.
  // Het eerste content-blok is dan een thinking-blok, dus tekstblokken zoeken.
  const model = modelFor("anthropic", settings) || AI_DEFAULT_MODELS.anthropic;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: Math.max(opts.maxTokens, 4000),
      output_config: { effort: "low" },
      messages: [{ role: "user", content: prompt }]
    }),
    signal: AbortSignal.timeout(120000)
  });
  if (!res.ok) throw new Error(`Anthropic-fout (${res.status}): ${await apiErrorText(res)}`);
  const data = await res.json();
  if (data.stop_reason === "refusal") throw new Error("Anthropic weigerde dit verzoek.");
  const text = (data.content || []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  return { model, text: text.trim() };
};

const askOpenai = async (prompt, opts, settings) => {
  const model = modelFor("openai", settings) || AI_DEFAULT_MODELS.openai;
  const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: opts.maxTokens,
      ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      messages: [{ role: "user", content: prompt }]
    }),
    signal: AbortSignal.timeout(120000)
  });
  if (!res.ok) throw new Error(`OpenAI-fout (${res.status}): ${await apiErrorText(res)}`);
  const data = await res.json();
  return { model, text: (data.choices?.[0]?.message?.content || "").trim() };
};

// Alle bruikbare providers in voorkeursvolgorde. "auto" = lokale Ollama
// (gratis), dan Anthropic, dan OpenAI. Een gekozen provider komt eerst; met
// doorval aan volgen de andere als reserve, anders staat hij alleen.
const aiCandidates = async () => {
  const settings = await readAiSettings();
  const envForced = (process.env.RN_AI_PROVIDER || "").toLowerCase();
  const chosen = settings.provider !== "auto" ? settings.provider : AI_PROVIDERS.includes(envForced) ? envForced : "";
  const order = chosen ? [chosen, ...(settings.fallback ? AI_PROVIDERS.filter((p) => p !== chosen) : [])] : AI_PROVIDERS;
  const list = [];
  for (const provider of order) {
    if (provider === "ollama") {
      const models = await ollamaModels();
      if (Array.isArray(models) && models.length) list.push({ provider, models, settings });
    } else if (provider === "anthropic" && process.env.ANTHROPIC_API_KEY) {
      list.push({ provider, settings });
    } else if (provider === "openai" && process.env.OPENAI_API_KEY) {
      list.push({ provider, settings });
    }
  }
  return list;
};

// opts.json vraagt geldige JSON; opts.maxTokens geeft ruimte voor langere
// antwoorden; opts.freeOnly laat enkel Ollama toe (bulk mag niet stilletjes
// betalen). Faalt een provider (krediet op, model weg, netwerk), dan probeert
// callAi de volgende en meldt via fallbackFrom welke er faalden.
const callAi = async (prompt, opts = {}) => {
  const request = { json: Boolean(opts.json), maxTokens: opts.maxTokens || 500 };
  const candidates = (await aiCandidates()).filter((item) => !opts.freeOnly || !PAID_PROVIDERS.has(item.provider));
  if (!candidates.length) return { available: false, provider: "ollama" };
  const failures = [];
  for (const candidate of candidates) {
    try {
      const answer =
        candidate.provider === "ollama"
          ? await askOllama(prompt, request, candidate.models, candidate.settings)
          : candidate.provider === "anthropic"
            ? await askAnthropic(prompt, request, candidate.settings)
            : await askOpenai(prompt, request, candidate.settings);
      return { available: true, provider: candidate.provider, ...answer, fallbackFrom: failures };
    } catch (error) {
      failures.push({ provider: candidate.provider, error: error.message });
    }
  }
  throw new Error(`Geen enkele AI lukte — ${failures.map((item) => `${item.provider}: ${item.error}`).join(" | ")}`);
};

// --- Fouten-logboek: alle repos met een blijvende lastError, nieuwste eerst ---
app.get("/api/problems", async (_req, res) => {
  try {
    const store = await readStore();
    const problems = store.repos
      .filter((repo) => repo.lastError)
      .map((repo) => ({
        id: repo.id,
        owner: repo.owner,
        name: repo.name,
        fullName: repo.fullName,
        error: repo.lastError,
        diagnosis: repo.lastDiagnosis || null
      }))
      .sort((a, b) => String(b.error.at || "").localeCompare(String(a.error.at || "")));
    res.json({ problems });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- AI-probleemoplosser: stuurt de runlog + context naar de AI (standaard
// lokale Ollama, gratis) en bewaart oorzaak + fix-stappen op het record.
// Alleen op klik — nooit automatisch, dus geen RAM/tokens zonder vraag. ---
app.post("/api/notebook/:owner/:repo/diagnose", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const log = (await tailLog(repo)).slice(-4000);
    if (!log.trim() && !repo.lastError) return res.status(400).json({ error: "Geen runlog of fout om te onderzoeken." });

    let commands = null;
    let facts = [];
    try {
      const target = cloneTarget(repo);
      if (await fileExists(target)) {
        commands = await detectRuntime(target);
        facts = await runtimeFacts(target, commands);
      }
    } catch {}
    const prompt = [
      "Je bent een nuchtere Windows-devops-hulp. Een lokale app (Repo Notebook) probeerde een GitHub-repo te installeren of starten en dat faalde.",
      staleNote(log, commands),
      `Repo: ${repo.fullName} (${repo.language || "onbekende taal"})`,
      commands
        ? `Gedetecteerde commando's: install = ${commands.install?.label || "-"} | start = ${commands.start?.label || "-"}`
        : "De repo is (nog) niet gekloond.",
      ...facts,
      repo.lastError ? `Laatst geregistreerde fout (${repo.lastError.op}, ${repo.lastError.at}): ${repo.lastError.message}` : "",
      "Runlog (staart, oudste eerst):",
      "```",
      log || "(leeg)",
      "```",
      `Antwoord in het ${req.locale === "nl" ? "Nederlands" : "Engels (English)"}, kort en concreet, zonder disclaimers:`,
      "1) Oorzaak — één zin.",
      "2) Fix — genummerde stappen voor Windows.",
      "3) Als het aan de repo zelf ligt (ontbrekende .env-sleutel, bezette poort, verkeerde Node/Python-versie): zeg precies wat."
    ].filter(Boolean).join("\n");

    const result = await callAi(prompt);
    if (!result.available) return res.status(503).json({ error: "Geen AI beschikbaar — start Ollama of zet een API-key." });
    const diagnosis = { at: new Date().toISOString(), provider: result.provider, model: result.model, advice: result.text };
    const updated = await patchRepo(repo, { lastDiagnosis: diagnosis });
    res.json({ diagnosis, repo: updated });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- AI-autofix: de AI stelt commando's voor, de gebruiker keurt ze één
// voor één goed in de UI, daarna probeert de UI install/start opnieuw.
// /plan voert niets uit; /run voert enkel het ene commando uit dat de
// gebruiker net aanklikte (zelfde vertrouwen als de terminal-lade). ---
const AUTOFIX_TIMEOUT_MS = 10 * 60 * 1000;
const AUTOFIX_MAX_OUTPUT = 20000;
const autofixBusy = new Set();

app.post("/api/notebook/:owner/:repo/autofix/plan", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Kloon de repo eerst." });

    const round = Math.min(Math.max(Number(req.body?.round) || 1, 1), AUTOFIX_MAX_ROUNDS);
    const history = (Array.isArray(req.body?.history) ? req.body.history : []).slice(-12).map((item) => ({
      command: String(item?.command || "").slice(0, 1000),
      ok: Boolean(item?.ok),
      skipped: Boolean(item?.skipped),
      code: Number.isFinite(item?.code) ? item.code : null,
      output: String(item?.output || "").slice(-1000)
    }));
    const log = (await tailLog(repo)).slice(-4000);
    if (!log.trim() && !repo.lastError) return res.status(400).json({ error: "Geen fout of runlog om te fixen." });

    let commands = null;
    let facts = [];
    try {
      commands = await detectRuntime(target);
      facts = await runtimeFacts(target, commands);
    } catch {}
    const result = await callAi(buildAutofixPrompt({ repo, commands, log, round, history, facts, stale: staleNote(log, commands), locale: req.locale }), { json: true, maxTokens: 900 });
    if (!result.available) return res.status(503).json({ error: "Geen AI beschikbaar — start Ollama of zet een API-key." });
    const fallbackRetry = repo.lastError?.op === "install" ? "install" : "start";
    const plan = {
      ...parseAutofixPlan(result.text, fallbackRetry),
      at: new Date().toISOString(),
      round,
      provider: result.provider,
      model: result.model
    };
    const updated = await patchRepo(repo, { lastAutofix: plan });
    res.json({ plan, repo: updated });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

const autofixShell = (command) =>
  process.platform === "win32"
    ? { cmd: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command] }
    : { cmd: "/bin/sh", args: ["-c", command] };

const killTree = (child) => {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => {});
  } else {
    child.kill("SIGTERM");
  }
};

const runAutofixCommand = (repo, target, command) =>
  new Promise((resolve) => {
    const shell = autofixShell(command);
    let output = "";
    let timedOut = false;
    const collect = (chunk) => {
      const text = chunk.toString();
      output = (output + text).slice(-AUTOFIX_MAX_OUTPUT);
      appendLog(repo, text).catch(() => {});
    };
    let child;
    try {
      child = spawn(shell.cmd, shell.args, {
        cwd: target,
        shell: false,
        windowsHide: true,
        // npm audit/fund/update-check doen netwerkcalls die hier minutenlang
        // konden hangen na een geslaagde install; voor een fix zijn ze nutteloos.
        env: {
          ...childEnv(),
          GIT_TERMINAL_PROMPT: "0",
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false"
        }
      });
    } catch (error) {
      resolve({ ok: false, code: null, output: error.message });
      return;
    }
    child.stdin.end();
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, AUTOFIX_TIMEOUT_MS);
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, output: `${output}\n${error.message}`.trim() });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) output += "\n[autofix] gestopt na 10 minuten.";
      resolve({ ok: code === 0 && !timedOut, code, output });
    });
  });

app.post("/api/notebook/:owner/:repo/autofix/run", async (req, res) => {
  let repo;
  try {
    const store = await readStore();
    repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Kloon de repo eerst." });
    const command = typeof req.body?.command === "string" ? req.body.command.trim() : "";
    const invalid = validateCommand(command);
    if (invalid) return res.status(400).json({ error: invalid });
    if (running.has(repo.id)) return res.status(409).json({ error: "De app van deze repo draait nog — stop hem eerst (Windows vergrendelt anders bestanden)." });
    if (autofixBusy.has(repo.id)) return res.status(409).json({ error: "Er loopt al een fix-commando voor deze repo." });

    autofixBusy.add(repo.id);
    try {
      await appendLog(repo, `\n\n$ [AI-fix] ${command}\n`);
      const result = await runAutofixCommand(repo, target, command);
      await appendLog(repo, `\n[AI-fix ${result.ok ? "ok" : `mislukt, code ${result.code ?? "?"}`}]\n`);
      res.json({ command, ...result, output: result.output.slice(-4000) });
    } finally {
      autofixBusy.delete(repo.id);
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Liveness for the Electron shell: must answer instantly, so no external
// probes here (the Ollama check in resolveAi can take seconds when nothing
// listens on the Ollama port). ---
app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

// --- Capabilities the UI needs to know about (which AI is usable, GH rate limit) ---
// resolveAi probes Ollama with a 2.5s timeout; when Ollama is down every call
// pays that wait, so cache the outcome briefly instead of re-probing per request.
const AI_STATUS_TTL = 15000;
let aiStatusCache = { at: 0, value: null };
app.get("/api/config", async (_req, res) => {
  if (!aiStatusCache.value || Date.now() - aiStatusCache.at > AI_STATUS_TTL) {
    aiStatusCache = { at: Date.now(), value: await resolveAi() };
  }
  const ai = aiStatusCache.value;
  res.json({ ai: ai.available, aiProvider: ai.provider, token: Boolean(process.env.GITHUB_TOKEN) });
});

// --- AI-keuzemenu: huidige instelling + wat er kan (lokale Ollama-modellen,
// welke API-keys er zijn — enkel ja/nee, nooit de key zelf). ---
app.get("/api/ai-settings", async (_req, res) => {
  try {
    const [settings, models] = await Promise.all([readAiSettings(), ollamaModels()]);
    res.json({
      settings,
      defaults: AI_DEFAULT_MODELS,
      ollama: { running: Array.isArray(models), models: (models || []).filter((m) => !/:cloud$/i.test(m)).sort() },
      keys: { anthropic: Boolean(process.env.ANTHROPIC_API_KEY), openai: Boolean(process.env.OPENAI_API_KEY) },
      active: await resolveAi().then((ai) => ({ provider: ai.provider, available: ai.available }))
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/ai-settings", async (req, res) => {
  try {
    const settings = await writeAiSettings(req.body || {});
    aiStatusCache = { at: 0, value: null };
    res.json({ settings, active: await resolveAi().then((ai) => ({ provider: ai.provider, available: ai.available })) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Test de gekozen AI met één kort vraagje, zodat je meteen ziet of de
// key/het model werkt (en welke provider effectief antwoordde). ---
app.post("/api/ai-settings/test", async (_req, res) => {
  try {
    const started = Date.now();
    const result = await callAi('Antwoord met exact het woord "ok".', { maxTokens: 20 });
    if (!result.available) return res.status(503).json({ error: "Geen AI beschikbaar — start Ollama of zet een API-key." });
    res.json({ provider: result.provider, model: result.model, reply: result.text.slice(0, 80), ms: Date.now() - started, fallbackFrom: result.fallbackFrom });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bulk add: paste any text (e.g. an Instagram caption) and save every
// github.com/owner/repo it mentions in one go. ---
app.post("/api/notebook/bulk", async (req, res) => {
  try {
    const text = String(req.body?.text || "");
    const explicit = Array.isArray(req.body?.urls) ? req.body.urls : [];
    const found = [...text.matchAll(/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/gi)].map(
      (m) => `${m[1]}/${m[2].replace(/\.git$/i, "")}`
    );
    const slugs = [...new Set([...explicit, ...found].map((s) => String(s).trim()).filter(Boolean))].slice(0, 40);
    const added = [];
    const existed = [];
    const failed = [];
    for (const slug of slugs) {
      try {
        const { owner, repo } = parseRepo(slug);
        const result = await upsertRepo(await fetchRepo(owner, repo));
        (result.existed ? existed : added).push(result.repo.fullName);
      } catch (error) {
        failed.push({ slug, error: error.message });
      }
    }
    res.json({ added, existed, failed, repos: (await readStore()).repos });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Import a user's public GitHub stars as a starter shelf (new repos only,
// never overwriting a repo you already curated). ---
app.post("/api/import-stars", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    if (!ownerPart.test(username)) return res.status(400).json({ error: "Invalid GitHub username." });

    const collected = [];
    for (let page = 1; page <= 4; page++) {
      const items = await gh(`https://api.github.com/users/${username}/starred?per_page=100&page=${page}`).catch(() => []);
      if (!Array.isArray(items) || !items.length) break;
      collected.push(...items);
      if (items.length < 100) break;
    }

    const store = await readStore();
    const have = new Set(store.repos.map((r) => r.id));
    let added = 0;
    let existed = 0;
    for (const meta of collected) {
      const id = meta.full_name?.toLowerCase();
      if (!id) continue;
      if (have.has(id)) {
        existed += 1;
        continue;
      }
      try {
        await upsertRepo(recordFromMeta(meta));
        have.add(id);
        added += 1;
      } catch {
        /* skip malformed */
      }
    }
    res.json({ added, existed, total: collected.length, repos: (await readStore()).repos });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Harvest (Oogst): preview repos from a GitHub account (their repos +
// stars), from pasted text/URLs (extract github.com links), or by searching
// tool names on GitHub. Returns candidates ONLY — nothing is saved until the
// user picks and the frontend calls /api/notebook/bulk. Rate-safe: capped
// counts, throttled search, and a clean stop when GitHub rate-limits us. ---
const HARVEST_RESERVED = new Set([
  "features", "about", "pricing", "marketplace", "sponsors", "settings", "topics",
  "collections", "trending", "explore", "search", "login", "join", "notifications",
  "orgs", "apps", "security", "readme", "site", "contact", "new", "organizations",
  "dashboard", "stars", "watching", "pulls", "issues", "codespaces"
]);

// Block SSRF to internal hosts when the Oogst tab fetches an external page.
const isPrivateHost = (host) => {
  const h = (host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return true;
  if (/^(127|10|0)\./.test(h) || /^169\.254\./.test(h) || /^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
};

app.post("/api/harvest", async (req, res) => {
  try {
    const source = String(req.body?.source || "").trim();
    if (!source) return res.status(400).json({ error: "Geef een GitHub-account, tool-namen of een pagina-URL." });

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isLimit = (err) => /\((403|429)\)/.test(err?.message || "") || /rate limit/i.test(err?.message || "");
    const byId = new Map();
    const notes = [];
    let rateLimited = false;

    const toCandidate = (r, tag) => {
      const fullName = r.full_name || `${r.owner?.login || ""}/${r.name || ""}`;
      const id = fullName.toLowerCase();
      if (!r.name || !id.includes("/")) return null;
      return {
        id, tag,
        owner: r.owner?.login || fullName.split("/")[0],
        name: r.name,
        fullName,
        url: r.html_url || `https://github.com/${fullName}`,
        stars: r.stargazers_count ?? 0,
        language: r.language || "",
        description: r.description || ""
      };
    };
    const add = (r, tag) => { const c = toCandidate(r, tag); if (c && !byId.has(c.id)) byId.set(c.id, c); };

    // Extract all github.com/owner/repo slugs from a blob of text (or fetched HTML).
    const slugsIn = (text) => [...new Set(
      [...String(text).matchAll(/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/gi)]
        .map((m) => `${m[1]}/${m[2].replace(/\.git$/i, "")}`)
        .filter((slug) => !HARVEST_RESERVED.has(slug.split("/")[0].toLowerCase()))
    )];

    // An account handle: a profile URL (single path segment) or a bare handle.
    let handle = null;
    const profile = source.match(/github\.com\/([A-Za-z0-9-]{1,39})\/?(?:[?#][^\s]*)?$/i);
    if (profile && !HARVEST_RESERVED.has(profile[1].toLowerCase())) handle = profile[1];
    else if (/^@?[A-Za-z0-9-]{1,39}$/.test(source) && !HARVEST_RESERVED.has(source.replace(/^@/, "").toLowerCase())) {
      handle = source.replace(/^@/, "");
    }

    // Enrich explicit owner/repo links (capped, throttled, limit-aware).
    const enrichLinks = async (slugs) => {
      for (const slug of slugs.slice(0, 30)) {
        if (rateLimited) break;
        const [o, n] = slug.split("/");
        try {
          add(await gh(`https://api.github.com/repos/${o}/${n}`), "link");
        } catch (err) {
          if (isLimit(err)) { rateLimited = true; break; }
          add({ full_name: `${o}/${n}`, name: n, owner: { login: o } }, "link"); // still saveable
        }
        await sleep(120);
      }
      if (slugs.length > 30) notes.push(`${slugs.length - 30} extra links overgeslagen (plafond 30).`);
    };
    // Search tool names on GitHub (capped, throttled, limit-aware).
    const searchNames = async (names, perName) => {
      for (const name of names) {
        if (rateLimited) break;
        try {
          // in:name → match the tool name in the repo name, not loosely in the
          // readme (which lets giant unrelated repos hijack the top spots).
          const data = await gh(`https://api.github.com/search/repositories?q=${encodeURIComponent(`${name} in:name`)}&sort=stars&order=desc&per_page=5`);
          (data.items || []).slice(0, perName).forEach((r) => add(r, "zoek"));
        } catch (err) {
          if (isLimit(err)) { rateLimited = true; notes.push("GitHub-zoeklimiet geraakt — even wachten en opnieuw."); break; }
        }
        await sleep(1200); // throttle: stay well under the search rate limit
      }
    };
    // Fetch one external page and return its HTML (SSRF-guarded, capped, timed).
    const fetchPage = async (rawUrl) => {
      let u;
      try { u = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`); } catch { return ""; }
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      if (isPrivateHost(u.hostname)) { notes.push(`Interne URL geweigerd: ${u.hostname}`); return ""; }
      try {
        const resp = await fetch(u.href, {
          redirect: "follow",
          signal: AbortSignal.timeout(12000),
          headers: { "User-Agent": "Mozilla/5.0 (RepoNotebook Oogst)", Accept: "text/html,application/xhtml+xml,*/*" }
        });
        if (!resp.ok) { notes.push(`Pagina ${u.hostname} gaf HTTP ${resp.status}.`); return ""; }
        try { if (isPrivateHost(new URL(resp.url).hostname)) return ""; } catch { /* keep */ }
        const ctype = resp.headers.get("content-type") || "";
        if (!/html|xml|text|json/i.test(ctype)) { notes.push(`Pagina ${u.hostname} is geen tekst (${ctype.split(";")[0] || "?"}).`); return ""; }
        let html = await resp.text();
        if (html.length > 4000000) html = html.slice(0, 4000000);
        return html;
      } catch (err) {
        notes.push(`Pagina ${u.hostname} niet opgehaald (${/timeout|abort/i.test(err?.message || "") ? "time-out" : "fout"}).`);
        return "";
      }
    };

    let mode;
    if (handle) {
      // The whole input is a GitHub account/handle → their repos + their stars.
      mode = "account";
      try {
        for (let page = 1; page <= 3; page++) {
          const items = await gh(`https://api.github.com/users/${handle}/repos?per_page=100&sort=updated&page=${page}`);
          if (!Array.isArray(items) || !items.length) break;
          items.forEach((r) => add(r, "eigen"));
          if (items.length < 100) break;
        }
      } catch (err) { if (isLimit(err)) rateLimited = true; }
      if (!rateLimited) {
        try {
          for (let page = 1; page <= 2; page++) {
            const items = await gh(`https://api.github.com/users/${handle}/starred?per_page=100&page=${page}`);
            if (!Array.isArray(items) || !items.length) break;
            items.forEach((r) => add(r, "star"));
            if (items.length < 100) break;
          }
        } catch (err) { if (isLimit(err)) rateLimited = true; }
      }
      // No account, or an account with nothing → treat the word as a tool name.
      if (byId.size === 0 && !rateLimited) {
        mode = "search";
        await searchNames([handle], 3);
        notes.push(`Geen repos onder "${handle}" — als tool-naam gezocht.`);
      }
    } else {
      // Free text / caption / page URL(s): optionally fetch external pages, then
      // harvest github links from source + fetched HTML, and search bare names.
      const rawUrls = [...source.matchAll(/https?:\/\/[^\s"'<>)]+/gi)].map((m) => m[0]);
      const bareDomains = source.split(/[\s,;]+/).map((t) => t.trim())
        .filter((t) => !/^https?:/i.test(t) && /^([a-z0-9-]+\.)+[a-z]{2,}(\/[^\s]*)?$/i.test(t));
      const pageUrls = [...new Set([...rawUrls, ...bareDomains])]
        .filter((u) => !/github\.com/i.test(u) && !/githubusercontent\.com/i.test(u))
        .slice(0, 3);
      let scanText = source;
      for (const pu of pageUrls) {
        const html = await fetchPage(pu);
        if (html) { scanText += "\n" + html; notes.push(`Pagina opgehaald: ${pu}`); }
      }
      const slugs = slugsIn(scanText);
      await enrichLinks(slugs);
      const covered = new Set([...byId.values()].map((c) => c.name.toLowerCase()));
      const tokens = source.split(/[\n,;]+/).map((t) => t.trim())
        .filter((t) => /^@?[A-Za-z0-9][A-Za-z0-9._+-]{1,39}$/.test(t))
        .filter((t) => !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(t) && !/^https?:/i.test(t)) // not a URL/domain
        .map((t) => t.replace(/^@/, "").toLowerCase())
        .filter((t) => !HARVEST_RESERVED.has(t) && !covered.has(t));
      const names = [...new Set(tokens)].slice(0, 10);
      if (names.length) await searchNames(names, 2);
      if (tokens.length > 10) notes.push("Meer dan 10 namen — enkel de eerste 10 gezocht.");
      mode = pageUrls.length ? "page" : slugs.length && names.length ? "mixed" : slugs.length ? "links" : "search";
    }

    if (rateLimited && !notes.some((n) => /limiet/i.test(n))) {
      notes.push("GitHub-limiet geraakt — een deel is opgehaald. Stel een token in (Toevoegen → token) of wacht even.");
    }
    const candidates = [...byId.values()].sort((a, b) => b.stars - a.stars);
    res.json({ mode, candidates, notes, rateLimited });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Merge an exported notebook (adds repos not already present). ---
app.post("/api/import", async (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.repos) ? req.body.repos : [];
    const store = await readStore();
    const have = new Set(store.repos.map((r) => r.id));
    const clean = [];
    for (const r of incoming) {
      if (!r || typeof r.id !== "string" || typeof r.fullName !== "string" || typeof r.owner !== "string" || typeof r.name !== "string") continue;
      if (have.has(r.id)) continue;
      have.add(r.id);
      clean.push(r);
    }
    if (clean.length) await writeStore({ repos: [...store.repos, ...clean] });
    res.json({ added: clean.length, repos: (await readStore()).repos });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- git pull a cloned repo (fast-forward only). ---
app.post("/api/notebook/:owner/:repo/pull", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.status(404).json({ error: "Repository is not cloned yet." });

    await appendLog(repo, "\n\n$ git pull --ff-only\n");
    const { out, err } = await runGit(["pull", "--ff-only"], target);
    await appendLog(repo, (out || "") + (err || ""));
    const updated = await patchRepo(repo, { pulledAt: new Date().toISOString() });
    res.json({ status: "pulled", output: (out || err || "").slice(-2000), repo: updated, runtime: await runtimeFor(updated) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- How many commits is the local clone behind its remote? ---
app.get("/api/notebook/:owner/:repo/updates", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.json({ cloned: false, behind: 0 });
    await runGit(["-c", "credential.helper=", "-c", "credential.interactive=false", "fetch", "--quiet"], target, 30000).catch(() => {});
    const { out } = await runGit(["rev-list", "--count", "HEAD..@{u}"], target).catch(() => ({ out: "0" }));
    res.json({ cloned: true, behind: parseInt(String(out).trim(), 10) || 0 });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Eén klik: alle clones fetchen en tellen wie achterloopt (cap 4 parallel). ---
app.get("/api/updates-all", async (_req, res) => {
  try {
    const store = await readStore();
    const cloned = [];
    for (const repo of store.repos) {
      const target = cloneTarget(repo);
      if (await fileExists(target)) cloned.push({ repo, target });
    }
    const results = [];
    let index = 0;
    const worker = async () => {
      while (index < cloned.length) {
        const item = cloned[index++];
        try {
          // 30s per fetch: één corrupte of tergend trage clone mag de rest
          // niet ophouden (fetch is normaal 1-2s).
          await runGit(["-c", "credential.helper=", "-c", "credential.interactive=false", "fetch", "--quiet"], item.target, 30000);
          const { out } = await runGit(["rev-list", "--count", "HEAD..@{u}"], item.target, 15000).catch(() => ({ out: "0" }));
          results.push({ id: item.repo.id, behind: parseInt(String(out).trim(), 10) || 0 });
        } catch (error) {
          results.push({ id: item.repo.id, behind: 0, error: error.message.slice(0, 120) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, cloned.length) }, worker));
    res.json({ items: results, checkedAt: new Date().toISOString() });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Dubbel-detectie: staat een opgeslagen repo óók ergens anders gekloond
// (bv. in een eigen clones-map, opgegeven via RN_EXTRA_CLONE_DIRS)? Match op
// de remote-URL in .git/config, met mapnaam als fallback. Cache 10 min. ---
const extraCloneDirs = () =>
  (process.env.RN_EXTRA_CLONE_DIRS || "")
    .split(";")
    .map((dir) => dir.trim())
    .filter(Boolean);

let externalCloneCache = { at: 0, map: null };
const scanExternalClones = async () => {
  if (externalCloneCache.map && Date.now() - externalCloneCache.at < 600000) return externalCloneCache.map;
  const map = new Map();
  for (const dir of extraCloneDirs()) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const repoPath = path.join(dir, entry.name);
      const config = await fs.readFile(path.join(repoPath, ".git", "config"), "utf8").catch(() => "");
      const match = config.match(/github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/);
      if (match) {
        map.set(`${match[1]}/${match[2].replace(/\.git$/i, "")}`.toLowerCase(), repoPath);
      } else {
        map.set(`*/${entry.name.toLowerCase()}`, repoPath);
      }
    }
  }
  externalCloneCache = { at: Date.now(), map };
  return map;
};

app.get("/api/duplicates", async (_req, res) => {
  try {
    const store = await readStore();
    const map = await scanExternalClones();
    const items = [];
    for (const repo of store.repos) {
      const hit = map.get(repo.id) || map.get(`*/${repo.name.toLowerCase()}`);
      if (hit) items.push({ id: repo.id, path: hit });
    }
    res.json({ items, dirs: extraCloneDirs() });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- On-disk size of a clone (walked on demand, not on every poll). ---
const dirSize = async (dir) => {
  let total = 0;
  const walk = async (d) => {
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(p);
      else {
        try {
          total += (await fs.stat(p)).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  await walk(dir);
  return total;
};

app.get("/api/notebook/:owner/:repo/size", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo);
    if (!(await fileExists(target))) return res.json({ bytes: 0 });
    res.json({ bytes: await dirSize(target) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Delete the cloned files (frees disk) but keep the saved entry. ---
app.post("/api/notebook/:owner/:repo/delete-clone", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    const target = cloneTarget(repo); // guarded: cannot escape the data dir
    const run = running.get(repo.id);
    if (run) {
      if (process.platform === "win32") spawn("taskkill.exe", ["/PID", String(run.child.pid), "/T", "/F"], { shell: false });
      else run.child.kill("SIGTERM");
      running.delete(repo.id);
    }
    stopTerminalSession(repo);
    terminalSessions.delete(repo.id);
    await fs.rm(target, { recursive: true, force: true });
    const updated = await patchRepo(repo, { cloneStatus: "", localPath: "", installStatus: "" });
    res.json({ status: "deleted", repo: updated, runtime: await runtimeFor(updated) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- AI "is this worth trying?" verdict (only when ANTHROPIC_API_KEY is set). ---
const buildVerdictPrompt = (repo, locale = "en") => `Help decide whether a GitHub repository is worth trying. Be honest and concise.

Repo: ${repo.fullName}
Beschrijving: ${repo.description || "(geen)"}
Taal: ${repo.language || "?"} | Sterren: ${repo.stars} | Forks: ${repo.forks} | Open issues: ${repo.openIssues}
Laatste push: ${repo.pushedAt || "?"} | Gearchiveerd: ${repo.archived ? "ja" : "nee"}
Topics: ${(repo.topics || []).join(", ") || "(geen)"}

README (ingekort):
${(repo.readme || "(geen readme)").slice(0, 4000)}

Answer in ${locale === "nl" ? "Dutch" : "English"}, using at most 6 sentences:
1. Wat doet dit precies? (1-2 zinnen)
2. Voor wie / wanneer nuttig?
3. Indruk van kwaliteit/activiteit (onderhouden? af?).
4. Eindoordeel: de moeite om te proberen? (ja / misschien / eerder niet) + 1 reden.`;

app.post("/api/notebook/:owner/:repo/verdict", async (req, res) => {
  try {
    const store = await readStore();
    const repo = findRepo(store, req.params.owner, req.params.repo);
    if (!repo) return res.status(404).json({ error: "Repository is not saved yet." });
    if (repo.aiVerdict && (repo.aiVerdictLanguage || "nl") === req.locale && !req.body?.refresh) {
      return res.json({ available: true, verdict: repo.aiVerdict, provider: repo.aiProvider || "", cached: true });
    }

    const result = await callAi(buildVerdictPrompt(repo, req.locale));
    if (!result.available) return res.json({ available: false, provider: result.provider });

    const verdict = result.text;
    const updated = await patchRepo(repo, { aiVerdict: verdict, aiVerdictAt: new Date().toISOString(), aiProvider: result.provider, aiVerdictLanguage: req.locale });
    res.json({ available: true, verdict, provider: result.provider, model: result.model || "", repo: updated });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bulk-AI: werk alle repos zonder oordeel af, sequentieel via de lokale
// provider (Ollama gratis). Achtergrondjob; GET geeft de voortgang. Stopt
// zichzelf na 5 fouten op rij zodat een platte provider geen 60 fouten stapelt. ---
let bulkVerdict = { running: false, total: 0, done: 0, current: "", errors: [], provider: "", startedAt: "" };

app.get("/api/verdicts/bulk", (_req, res) => res.json(bulkVerdict));

app.post("/api/verdicts/bulk", async (req, res) => {
  try {
    if (bulkVerdict.running) return res.json(bulkVerdict);
    const store = await readStore();
    const missing = store.repos.filter((repo) => !repo.aiVerdict);
    if (!missing.length) return res.json({ ...bulkVerdict, running: false, total: 0, done: 0 });
    const ai = await resolveAi();
    if (!ai.available) return res.status(400).json({ error: "Geen AI beschikbaar — start Ollama of zet een API-key." });
    // Bulk = tientallen calls. Standaard enkel via de gratis lokale Ollama;
    // een betalende key gebruiken moet een bewuste keuze zijn (force: true).
    const force = Boolean(req.body?.force);
    if (ai.provider !== "ollama" && !force) {
      return res.status(400).json({ error: `Bulk zou nu via ${ai.provider} lopen (betalend). Start Ollama voor gratis lokale oordelen, of forceer bewust.`, needsForce: true });
    }

    bulkVerdict = { running: true, total: missing.length, done: 0, current: "", errors: [], provider: ai.provider, startedAt: new Date().toISOString() };
    (async () => {
      let consecutiveErrors = 0;
      for (const repo of missing) {
        bulkVerdict.current = repo.fullName;
        try {
          const result = await callAi(buildVerdictPrompt(repo, req.locale), { freeOnly: !force });
          if (!result.available) throw new Error("AI-provider weggevallen");
          await patchRepo(repo, { aiVerdict: result.text, aiVerdictAt: new Date().toISOString(), aiProvider: result.provider, aiVerdictLanguage: req.locale });
          consecutiveErrors = 0;
        } catch (error) {
          consecutiveErrors += 1;
          bulkVerdict.errors.push(`${repo.fullName}: ${error.message.slice(0, 100)}`);
          if (consecutiveErrors >= 5) {
            bulkVerdict.errors.push("Gestopt na 5 fouten op rij.");
            break;
          }
        }
        bulkVerdict.done += 1;
      }
      bulkVerdict.running = false;
      bulkVerdict.current = "";
    })();
    res.json(bulkVerdict);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Unknown /api/* paths get a JSON 404 instead of falling through to the SPA.
app.use("/api", (req, res) => {
  res.status(404).json({ error: `Unknown API route: ${req.method} /api${req.path}` });
});

if (production) {
  const dist = path.join(root, "dist");
  app.use(express.static(dist));
  app.get("*", (_req, res) => createReadStream(path.join(dist, "index.html")).pipe(res));
} else {
  const { createServer } = await import("vite");
  const vite = await createServer({ root, appType: "spa", server: { middlewareMode: true } });
  app.use(vite.middlewares);
}

await ensureData();

// --- server.json: tells clients (the Obsidian plugin, scripts) where this
// server lives. The desktop app picks a free port at every start, so the port
// can't be hardcoded anywhere else. Removed again on a clean shutdown; a
// stale file after a hard kill is harmless (clients probe before trusting it).
const serverInfoPath = path.join(dataDir, "server.json");
const writeServerInfo = async () => {
  try {
    await fs.writeFile(
      serverInfoPath,
      `${JSON.stringify({ port, pid: process.pid, startedAt: new Date().toISOString(), dataDir, mode: production ? "production" : "dev", mcp: mcpEndpoint }, null, 2)}\n`
    );
  } catch {
    /* non-fatal */
  }
};
const removeServerInfo = () => {
  try {
    const current = JSON.parse(readFileSync(serverInfoPath, "utf8"));
    if (current.pid === process.pid) unlinkSync(serverInfoPath);
  } catch {
    /* already gone or not ours */
  }
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    stopAllTerminals();
    removeServerInfo();
    process.exit(0);
  });
}
process.on("exit", removeServerInfo);

app.listen(port, "127.0.0.1", () => {
  console.log(`Repo Notebook running at http://127.0.0.1:${port}`);
  void writeServerInfo();
});
