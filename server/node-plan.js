const command = (cmd, args) => ({ cmd, args, label: [cmd, ...args].join(" ") });

export const nodePlan = (pkg, pnpmLock, windows) => {
  const scripts = pkg.scripts || {};
  const script = ["dev", "start", "serve", "preview"].find(key => typeof scripts[key] === "string" && scripts[key].trim());
  const pnpm = pkg.packageManager ? /^pnpm@/.test(pkg.packageManager) : pnpmLock;
  const manager = pnpm ? "pnpm" : "npm";
  const unsupported = windows && script && /^\.\/[\w-]+$/.test(scripts[script].trim());
  return {
    type: "Node",
    install: command(manager, ["install"]),
    start: !script || unsupported ? null : command(manager, script === "start" && !pnpm ? ["start"] : ["run", script]),
    startReason: unsupported ? "Dit startscript roept rechtstreeks een Unix-bestand aan; de standaard Windows-shell kan dat niet starten." : ""
  };
};
