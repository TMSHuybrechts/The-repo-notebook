const command = (cmd, args) => ({ cmd, args, label: [cmd, ...args].join(" ") });

// packageManager in package.json wint; anders bepaalt de lockfile het. Een
// gekozen script dat zelf "yarn …" aanroept (bv. CasaOS) werkt enkel als yarn
// de scripts draait, dus ook dan yarn.
const pickManager = (pkg, pnpmLock, yarnLock, script) => {
  const declared = /^(npm|pnpm|yarn)@/.exec(pkg.packageManager || "")?.[1];
  if (declared) return declared;
  if (pnpmLock) return "pnpm";
  if (yarnLock) return "yarn";
  if (script && /(^|[\s;&|])yarn(\s|$)/.test(pkg.scripts[script])) return "yarn";
  return "npm";
};

export const nodePlan = (pkg, pnpmLock, windows, yarnLock = false) => {
  const scripts = pkg.scripts || {};
  const script = ["dev", "start", "serve", "preview"].find(key => typeof scripts[key] === "string" && scripts[key].trim());
  const manager = pickManager({ ...pkg, scripts }, pnpmLock, yarnLock, script);
  const unsupported = windows && script && /^\.\/[\w-]+$/.test(scripts[script].trim());
  return {
    type: "Node",
    install: command(manager, ["install"]),
    start: !script || unsupported ? null : command(manager, script === "start" && manager === "npm" ? ["start"] : ["run", script]),
    startReason: unsupported ? "Dit startscript roept rechtstreeks een Unix-bestand aan; de standaard Windows-shell kan dat niet starten." : ""
  };
};
