import React, { useEffect, useState } from "react";
import { CheckCircle2, Cpu, Loader2, X, XCircle, Zap } from "lucide-react";
import { loadAiSettings, saveAiSettings, testAiSettings } from "./api";
import { t } from "./i18n";

// AI-keuzemenu: welke AI de diagnose, AI-fix en oordelen gebruiken.
// Lokale Ollama is gratis maar kost RAM; Anthropic/OpenAI kosten geld per
// vraag. Met "doorval" probeert de app de volgende als de eerste faalt
// (krediet op, Ollama uit) — bulk-oordelen vallen nooit door naar betalend.
const PROVIDERS = [
  { id: "auto", label: "Automatisch", hint: "Ollama als die draait, anders Anthropic, dan OpenAI" },
  { id: "ollama", label: "Ollama (lokaal)", hint: "Gratis, draait op je eigen GPU — kost RAM" },
  { id: "anthropic", label: "Anthropic (Claude)", hint: "Betalend per vraag, sterk in code" },
  { id: "openai", label: "OpenAI", hint: "Betalend per vraag" }
];

export function AiSettingsDialog({ onClose }) {
  const [info, setInfo] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [test, setTest] = useState(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    loadAiSettings()
      .then((data) => {
        setInfo(data);
        setDraft(data.settings);
      })
      .catch((err) => setError(err.message));
  }, []);

  const update = (patch) => {
    setDraft((current) => ({ ...current, ...patch }));
    setSaved(false);
    setTest(null);
  };
  const setModel = (provider, value) => update({ models: { ...draft.models, [provider]: value } });

  const save = async () => {
    setBusy("save");
    setError("");
    try {
      const data = await saveAiSettings(draft);
      setDraft(data.settings);
      setInfo((current) => ({ ...current, settings: data.settings, active: data.active }));
      setSaved(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const runTest = async () => {
    setBusy("test");
    setError("");
    setTest(null);
    try {
      if (!saved) await save();
      setTest({ ok: true, ...(await testAiSettings()) });
    } catch (err) {
      setTest({ ok: false, error: err.message });
    } finally {
      setBusy("");
    }
  };

  const keyMissing = (id) => (id === "anthropic" || id === "openai") && info && !info.keys[id];

  return (
    <div className="modal-backdrop" role="presentation">
      <section aria-label={t("AI-instellingen")} className="clone-modal ai-modal" role="dialog">
        <div className="modal-head">
          <div>
            <h2>{t("Welke AI gebruikt de app?")}</h2>
            <p>{t("Voor AI-diagnose, AI-fix en \"is dit de moeite?\"-oordelen.")}</p>
          </div>
          <button aria-label={t("Sluit AI-venster")} className="icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        {error && <div className="clone-error">{error}</div>}
        {!draft && !error && (
          <div className="mcp-loading">
            <Loader2 className="spin" size={18} /> {t("Laden…")}
          </div>
        )}
        {draft && info && (
          <>
            <div className="ai-providers" role="radiogroup" aria-label={t("AI-provider")}>
              {PROVIDERS.map((item) => (
                <label className={`ai-provider ${draft.provider === item.id ? "on" : ""} ${keyMissing(item.id) ? "disabled" : ""}`} key={item.id}>
                  <input
                    checked={draft.provider === item.id}
                    disabled={keyMissing(item.id)}
                    name="ai-provider"
                    onChange={() => update({ provider: item.id })}
                    type="radio"
                  />
                  <strong>{t(item.label)}</strong>
                  <span>
                    {keyMissing(item.id)
                      ? t("Geen API-key gevonden")
                      : item.id === "ollama" && !info.ollama.running
                        ? t("Ollama draait nu niet")
                        : t(item.hint)}
                  </span>
                </label>
              ))}
            </div>

            <div className="ai-models">
              <label className="mcp-field">
                <span>{t("Ollama-model")}</span>
                <select onChange={(event) => setModel("ollama", event.target.value)} value={draft.models.ollama}>
                  <option value="">{t("Eerste lokale model (automatisch)")}</option>
                  {draft.models.ollama && !info.ollama.models.includes(draft.models.ollama) && (
                    <option value={draft.models.ollama}>{t("{0} (niet gevonden)", [draft.models.ollama])}</option>
                  )}
                  {info.ollama.models.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </label>
              <label className="mcp-field">
                <span>{t("Anthropic-model")}</span>
                <input
                  onChange={(event) => setModel("anthropic", event.target.value)}
                  placeholder={info.defaults.anthropic}
                  spellCheck={false}
                  value={draft.models.anthropic}
                />
              </label>
              <label className="mcp-field">
                <span>{t("OpenAI-model")}</span>
                <input onChange={(event) => setModel("openai", event.target.value)} placeholder={info.defaults.openai} spellCheck={false} value={draft.models.openai} />
              </label>
            </div>

            <label className="ai-fallback">
              <input checked={draft.fallback} onChange={(event) => update({ fallback: event.target.checked })} type="checkbox" />
              <span>
                <strong>{t("Doorvallen als de AI faalt")}</strong> {t("— bv. Anthropic zonder krediet → OpenAI. Bulk-oordelen vallen nooit door naar een betalende AI.")}
              </span>
            </label>

            <div className="ai-actions">
              <button className="ai-save" disabled={busy !== ""} onClick={save} type="button">
                {busy === "save" ? <Loader2 className="spin" size={14} /> : <CheckCircle2 size={14} />} {saved ? t("Bewaard") : t("Bewaren")}
              </button>
              <button disabled={busy !== ""} onClick={runTest} title={t("Stuurt één kort vraagje naar de gekozen AI")} type="button">
                {busy === "test" ? <Loader2 className="spin" size={14} /> : <Zap size={14} />} {t("Test")}
              </button>
              <span className="ai-active">
                <Cpu size={13} /> {t("Nu actief: {0}", [info.active.available ? info.active.provider : t("geen")])}
              </span>
            </div>

            {test && test.ok && (
              <div className="ai-test good">
                <CheckCircle2 size={14} /> {t("{0} · {1} antwoordde in {2} s", [test.provider, test.model, (test.ms / 1000).toFixed(1)])}
                {test.fallbackFrom?.length > 0 && (
                  <div className="ai-test-fallback">
                    {t("Eerst geprobeerd en mislukt: {0}", [test.fallbackFrom.map((item) => `${item.provider} (${item.error.slice(0, 90)})`).join(", ")])}
                  </div>
                )}
              </div>
            )}
            {test && !test.ok && (
              <div className="ai-test bad">
                <XCircle size={14} /> {test.error}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
