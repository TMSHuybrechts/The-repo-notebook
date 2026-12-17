import fs from "node:fs/promises";

export async function packageRuntime(file, buildPlan) {
  try {
    const pkg = JSON.parse(await fs.readFile(file, "utf8"));
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new SyntaxError("Invalid package object");
    return await buildPlan(pkg);
  } catch {
    return {
      type: "Node",
      install: null,
      start: null,
      startReason: "package.json is ongeldig of onleesbaar. Controleer dit bestand; andere repos blijven beschikbaar.",
      runtimeError: "INVALID_PACKAGE_JSON"
    };
  }
}
