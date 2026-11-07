export const historyEntries = (repos, query = "") => repos
  .filter(repo => (repo.fullName || `${repo.owner}/${repo.name}`).toLowerCase().includes(query.trim().toLowerCase()))
  .map(repo => ({ repo, at: typeof repo.savedAt === "string" && repo.savedAt.trim() ? Date.parse(repo.savedAt) : NaN }))
  .sort((a, b) => (Number.isFinite(b.at) ? b.at : -Infinity) - (Number.isFinite(a.at) ? a.at : -Infinity) || a.repo.id.localeCompare(b.repo.id));

export const historyDay = at => {
  if (!Number.isFinite(at)) return "unknown";
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
