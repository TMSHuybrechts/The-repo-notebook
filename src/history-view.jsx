import React, { useMemo, useState } from "react";
import { historyDay, historyEntries } from "./history.js";
import "./history.css";

const day = new Intl.DateTimeFormat("nl-BE", { dateStyle: "full" });
const time = new Intl.DateTimeFormat("nl-BE", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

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
    <h2 id="history-title">Geschiedenis</h2>
    <p>Wanneer heb je welke repo toegevoegd aan je notebook? Nieuwste eerst, gegroepeerd per dag.</p>
    <label className="history-search">Zoek een repo
      <input type="search" value={query} placeholder="Naam of eigenaar…" onChange={event => { setQuery(event.target.value); setLimit(50); }} />
    </label>
    <p role="status">{entries.length} van {repos.length} repo’s{entries.length > limit ? ` · ${limit} getoond` : ""}</p>
    {!entries.length && <p>{repos.length ? "Geen repo’s gevonden voor deze zoekterm." : "Je notebook is nog leeg. Toegevoegde repo’s verschijnen hier automatisch."}</p>}
    {groups.map(group => <section className="history-day" key={group.key}>
      <h3>{group.key === "unknown" ? "Datum onbekend" : day.format(group.entries[0].at)} <small>· {counts[group.key]} repo’s</small></h3>
      <ul>{group.entries.map(({ repo, at }) => <li key={repo.id}>
        <button type="button" onClick={() => onOpenRepo(repo.id)}>
          <span><strong>{repo.fullName || `${repo.owner}/${repo.name}`}</strong>{repo.description && <small>{repo.description}</small>}</span>
          {Number.isFinite(at) ? <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString("nl-BE")}>{time.format(at)}</time> : <small>Onbekend</small>}
        </button>
      </li>)}</ul>
    </section>)}
    {entries.length > limit && <button type="button" onClick={() => setLimit(value => value + 50)}>Toon meer ({entries.length - limit} resterend)</button>}
    <p className="history-note">Alleen repo’s die nog in je notebook staan. Een daggroep is geen afzonderlijke import. Ontbrekende datums worden niet geschat.</p>
  </section>;
}
