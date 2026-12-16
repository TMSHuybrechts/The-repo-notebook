// Pure helpers voor runtime-detectie. Geen spawn hier: alles krijgt tekst of
// bestandslijsten binnen, zodat het met node:test te testen is.

const PREFERRED_MAX_PYTHON = [3, 13];

const parseVersion = (text) => {
  const match = /^(\d+)(?:\.(\d+))?/.exec(String(text || "").trim());
  return match ? [Number(match[1]), Number(match[2] || 0)] : null;
};

const compare = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);

// Ondersteunt de vormen die in pyproject/.python-version echt voorkomen:
// ">=3.12,<3.14", "~=3.11", "==3.12.*", "3.12", "!=3.13". Alleen major.minor
// telt: patchversies van de interpreter maken voor wheels niet uit.
export const satisfiesPython = (version, spec) => {
  if (!spec) return true;
  return String(spec).split(",").map(part => part.trim()).filter(Boolean).every(part => {
    const match = /^(>=|<=|==|!=|~=|>|<)?\s*([\d.]+)(\.\*)?$/.exec(part);
    if (!match) return true;
    const [, op = "==", raw] = match;
    const want = parseVersion(raw);
    const hasMinor = /^\d+\.\d+/.test(raw);
    const cmp = hasMinor ? compare(version, want) : version[0] - want[0];
    switch (op) {
      case ">=": return cmp >= 0;
      case ">": return cmp > 0;
      case "<=": return cmp <= 0;
      case "<": return cmp < 0;
      case "!=": return cmp !== 0;
      case "~=": return version[0] === want[0] && compare(version, want) >= 0;
      default: return cmp === 0;
    }
  });
};

export const requiresPythonFrom = ({ pyproject = "", pythonVersionFile = "" } = {}) => {
  const pinned = String(pythonVersionFile).split(/\r?\n/).map(line => line.trim()).find(line => /^\d+\.\d+/.test(line));
  if (pinned) {
    const [major, minor] = parseVersion(pinned);
    return `==${major}.${minor}`;
  }
  const match = /^\s*requires-python\s*=\s*["']([^"']+)["']/m.exec(String(pyproject));
  return match ? match[1].trim() : "";
};

// `py -0p` geeft regels als " -V:3.13 *   C:\Python313\python.exe".
export const parsePyLauncher = (output) =>
  String(output || "").split(/\r?\n/).map(line => {
    const match = /-V:(\d+\.\d+)\S*\s+\*?\s*(.+\.exe)\s*$/i.exec(line);
    if (!match) return null;
    const version = parseVersion(match[1]);
    return version ? { version, tag: match[1], exe: match[2].trim() } : null;
  }).filter(Boolean);

// Kies de interpreter die aan de eis voldoet; zonder harde eis liefst de
// nieuwste die niet nieuwer is dan 3.13 (3.14 mist nog vaak wheels).
export const pickPython = (installed, spec) => {
  const ok = installed.filter(item => satisfiesPython(item.version, spec))
    .sort((a, b) => compare(b.version, a.version));
  if (!ok.length) return null;
  return ok.find(item => compare(item.version, PREFERRED_MAX_PYTHON) <= 0) || ok[0];
};

export const pythonImageFor = (spec) => {
  for (const minor of [13, 12, 11, 14, 10]) {
    if (satisfiesPython([3, minor], spec)) return `python:3.${minor}`;
  }
  return "python:3.12";
};

export const venvVersionFrom = (pyvenvCfg) => {
  const match = /^\s*version(?:_info)?\s*=\s*([\d.]+)/m.exec(String(pyvenvCfg || ""));
  return match ? parseVersion(match[1]) : null;
};

// --- Go ---
// files: relatieve paden (met "/") van .go-bestanden die "package main" zijn.
export const goMainPackage = (mainFiles, repoName = "") => {
  const dirs = [...new Set(mainFiles
    .filter(file => !/_test\.go$/.test(file))
    .map(file => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "."))];
  if (dirs.includes(".")) return ".";
  const cmdDirs = dirs.filter(dir => /^cmd\/[^/]+$/.test(dir)).sort();
  const name = String(repoName).toLowerCase();
  const best = cmdDirs.find(dir => dir.slice(4).toLowerCase() === name)
    || cmdDirs.find(dir => name && dir.slice(4).toLowerCase().startsWith(name))
    || cmdDirs[0]
    || dirs.sort((a, b) => a.split("/").length - b.split("/").length)[0];
  return best ? `./${best}` : null;
};

export const goImageFor = (goMod) => {
  const match = /^\s*go\s+(\d+)\.(\d+)/m.exec(String(goMod || ""));
  return match ? `golang:${match[1]}.${match[2]}` : "golang:1";
};

// Feiten over de omgeving voor de AI-diagnose en AI-autofix, zodat die niet
// gokt naar Python-versies of Go-pakketten. Pure functie → testbaar.
export const describeRuntime = ({ commands, installed = [], venvVersion = null } = {}) => {
  if (!commands) return [];
  const lines = [`Runtime: ${commands.type || "onbekend"}.`];
  if (commands.type === "Python") {
    lines.push(`Python-eis van de repo: ${commands.pythonSpec || "geen (requires-python/.python-version ontbreekt)"}.`);
    if (installed.length) lines.push(`Geïnstalleerde Pythons (py -0p): ${installed.map(item => item.tag).join(", ")}.`);
    if (venvVersion) {
      const ok = satisfiesPython(venvVersion, commands.pythonSpec);
      lines.push(ok
        ? `Huidige .venv draait op Python ${venvVersion.join(".")} en VOLDOET aan de eis. Een Python-versiefout in de log is dus al opgelost: het advies is opnieuw Installeren, geen andere Python.`
        : `Huidige .venv draait op Python ${venvVersion.join(".")} en voldoet NIET aan de eis; de app bouwt hem bij Installeren opnieuw op.`);
    }
    lines.push("De app kiest zelf een passende Python via de py-launcher en bouwt een .venv met de verkeerde versie opnieuw op (--clear).");
    if (commands.installBlocked) lines.push(`Blokkade: ${commands.installBlocked}`);
  }
  if (commands.type === "Go" && commands.goPackage) lines.push(`Go main-package: ${commands.goPackage}.`);
  if (commands.type === "Node" && commands.install?.cmd) lines.push(`Package manager: ${commands.install.cmd}${commands.install.cmd === "yarn" ? " (via npm exec yarn@1; yarn hoeft niet globaal geïnstalleerd)" : ""}.`);
  if (commands.startReason) lines.push(`Opmerking: ${commands.startReason}`);
  return lines;
};

// Komt het laatste commando in de log niet overeen met wat de app nu kiest,
// dan is de fout in de log waarschijnlijk van een oudere detectie.
export const lastLogCommand = (log) => {
  const ran = [...String(log || "").matchAll(/^\$ (.+)$/gm)].map(match => match[1].trim());
  return ran.length ? ran[ran.length - 1] : "";
};

export const logIsStale = (log, commands) => {
  const last = lastLogCommand(log);
  if (!last || !commands) return false;
  const current = [
    ...(commands.install?.steps || [commands.install]).filter(Boolean).map(step => step.label),
    commands.install?.label,
    commands.start?.label
  ].filter(Boolean);
  return !last.startsWith("[AI-fix]") && !current.includes(last);
};

// Bovenaan de prompt: kleine modellen negeren een hint die tussen de rest staat.
export const staleNote = (log, commands) => {
  if (!logIsStale(log, commands)) return "";
  const now = [commands.install?.label, commands.start?.label].filter(Boolean).join(" → ");
  return [
    "BELANGRIJK — LEES DIT EERST:",
    `De fout in de runlog komt van een OUD commando (\`${lastLogCommand(log)}\`).`,
    `De app gebruikt nu: \`${now}\`. Die oude fout is dus vermoedelijk al opgelost.`,
    "Baseer je NIET op versies of paden uit die oude log. Het juiste advies is: klik opnieuw op Installeren/Starten en kom terug als er een nieuwe fout is."
  ].join("\n");
};

// --- Node vs Go ---
// Een package.json naast go.mod is vaak een SDK-generator of tooling (bv.
// CasaOS). Zonder dev-script en zonder frontend-tooling is het een Go-app.
export const packageJsonIsSidecar = (pkg) => {
  const dev = pkg?.scripts?.dev;
  return !(typeof dev === "string" && dev.trim()) && !hasFrontendTooling(pkg);
};

function hasFrontendTooling(pkg) {
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  return ["vite", "next", "react-scripts", "nuxt", "@sveltejs/kit", "astro", "webpack", "parcel", "electron"]
    .some(name => name in deps);
}
