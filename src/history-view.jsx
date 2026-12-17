import React, { useMemo, useState } from "react";
import { historyDay, historyEntries } from "./history.js";
import "./history.css";
import { getLocale, t } from "./i18n";

const dateLocale = () => (getLocale() === "nl" ? "nl-BE" : "en-GB");
const formatDay = (at) => new Intl.DateTimeFormat(dateLocale(), { dateStyle: "full" }).format(at);
const formatTime = (at) => new Intl.DateTimeFormat(dateLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(at);

export function HistoryView({ repos, onOpenRepo }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const entries = useMemo(() => historyEntries(repos, query), [repos, query]);
  const counts = useMemo(() => entries.reduce((all, entry) => {
    const key = historyDay(entry.at);
    all[key] = (all[key] || 0) + 1;
    return all;
  }, {}), [entries]);
  const groups = useMemo(() => entries.slice(0, limit).reduce((all, entry) => {
    const key = historyDay(entry.at);
    if (all.at(-1)?.key !== key) all.push({ key, entries: [] });
    all.at(-1).entries.push(entry);
    return all;
  }, []), [entries, limit]);

  return <section className="history-view" aria-labelledby="history-title">
    <h2 id="history-title">{t("Geschiedenis")}</h2>
    <p>{t("Wanneer heb je welke repo toegevoegd aan je notebook? Nieuwste eerst, gegroepeerd per dag.")}</p>
    <label className="history-search">{t("Zoek een repo")}
      <input type="search" value={query} placeholder={t("Naam of eigenaar…")} onChange={event => { setQuery(event.target.value); setLimit(50); }} />
    </label>
    <p role="status">{t("{0} van {1} repo’s", [entries.length, repos.length])}{entries.length > limit ? ` · ${t("{0} getoond", [limit])}` : ""}</p>
    {!entries.length && <p>{repos.length ? t("Geen repo’s gevonden voor deze zoekterm.") : t("Je notebook is nog leeg. Toegevoegde repo’s verschijnen hier automatisch.")}</p>}
    {groups.map(group => <section className="history-day" key={group.key}>
      <h3>{group.key === "unknown" ? t("Datum onbekend") : formatDay(group.entries[0].at)} <small>· {t("{0} repo’s", [counts[group.key]])}</small></h3>
      <ul>{group.entries.map(({ repo, at }) => <li key={repo.id}>
        <button type="button" onClick={() => onOpenRepo(repo.id)}>
          <span><strong>{repo.fullName || `${repo.owner}/${repo.name}`}</strong>{repo.description && <small>{repo.description}</small>}</span>
          {Number.isFinite(at) ? <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString(dateLocale())}>{formatTime(at)}</time> : <small>{t("Onbekend")}</small>}
        </button>
      </li>)}</ul>
    </section>)}
    {entries.length > limit && <button type="button" onClick={() => setLimit(value => value + 50)}>{t("Toon meer ({0} resterend)", [entries.length - limit])}</button>}
    <p className="history-note">{t("Alleen repo’s die nog in je notebook staan. Een daggroep is geen afzonderlijke import. Ontbrekende datums worden niet geschat.")}</p>
  </section>;
}
