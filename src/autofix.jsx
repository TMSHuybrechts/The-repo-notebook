import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Play, SkipForward, Square, Wand2, XCircle } from "lucide-react";
import { autofixPlan, autofixRun, installRepo, loadLog, loadRuntime, startContainer, startRepo } from "./api";
import { t } from "./i18n";

// AI-fix: de AI stelt PowerShell-commando's voor, jij keurt elk commando
// goed (of past het aan / slaat het over). Zijn ze allemaal afgehandeld,
// dan probeert de app zelf opnieuw te installeren/starten. Lukt dat niet,
// dan volgt automatisch een nieuwe ronde met wat al geprobeerd werd —
// maximaal MAX_ROUNDS keer.
const MAX_ROUNDS = 3;
const VERIFY_MS = 8000;
const VERIFY_STEP_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Na een start leeft het proces soms maar een paar seconden. Wacht even en
// kijk of het nog draait; een proces dat netjes met code 0 stopt (CLI-tool)
// telt ook als geslaagd.
const verifyStart = async (repo, isCancelled) => {
  for (let waited = 0; waited < VERIFY_MS; waited += VERIFY_STEP_MS) {
    await sleep(VERIFY_STEP_MS);
    if (isCancelled()) return { ok: false, cancelled: true };
    const runtime = await loadRuntime(repo);
    if (!runtime.running) {
      const { log } = await loadLog(repo);
      const exits = [...String(log || "").matchAll(/\[process exited with (-?\d+|null)\]/g)];
      const last = exits.at(-1)?.[1];
      return { ok: last === "0", runtime, output: String(log || "").slice(-1200) };
    }
  }
  return { ok: true, runtime: await loadRuntime(repo) };
};

export function AutofixPanel({ canStart, onRepoUpdate, onRuntime, repo, runtimeRunning }) {
  const [phase, setPhase] = useState("idle");
  const [plan, setPlan] = useState(null);
  const [round, setRound] = useState(1);
  const [history, setHistory] = useState([]);
  const [steps, setSteps] = useState([]);
  const [message, setMessage] = useState("");
  const cancelled = useRef(false);

  useEffect(() => {
    cancelled.current = true;
    setPhase("idle");
    setPlan(null);
    setSteps([]);
    setHistory([]);
    setMessage("");
  }, [repo.id]);

  const isCancelled = () => cancelled.current;

  const requestPlan = async (nextRound, nextHistory) => {
    setPhase("planning");
    setMessage("");
    setRound(nextRound);
    setHistory(nextHistory);
    try {
      const data = await autofixPlan(repo, nextRound, nextHistory);
      if (isCancelled()) return;
      if (data.repo) onRepoUpdate(data.repo);
      setPlan(data.plan);
      setSteps(data.plan.commands.map((item) => ({ ...item, edited: item.cmd, status: "pending", output: "" })));
      setPhase("review");
    } catch (err) {
      if (isCancelled()) return;
      setMessage(err.message);
      setPhase("error");
    }
  };

  const begin = () => {
    cancelled.current = false;
    requestPlan(1, []);
  };

  const stop = () => {
    cancelled.current = true;
    setPhase("idle");
    setMessage("");
  };

  const nextRoundOrGiveUp = (nextHistory, reason) => {
    if (round >= MAX_ROUNDS) {
      setHistory(nextHistory);
      setMessage(`${reason} ${t("Na {0} rondes geef ik het op — bekijk de log of de handmatige stappen.", [MAX_ROUNDS])}`);
      setPhase("failed");
      return;
    }
    requestPlan(round + 1, nextHistory);
  };

  const retry = async (nextHistory) => {
    const op = plan?.retry === "none" ? "" : plan?.retry || "start";
    if (!op) {
      setMessage(t("Volgens de AI valt er niets automatisch opnieuw te proberen."));
      setPhase("failed");
      return;
    }
    setPhase("retrying");
    const starter = repo.containerMode ? startContainer : startRepo;
    try {
      // In containermodus installeert start-container zelf in Docker.
      if (op === "install" && !repo.containerMode) {
        const data = await installRepo(repo);
        if (data.repo) onRepoUpdate(data.repo);
        if (data.runtime) onRuntime(data.runtime);
        if (!canStart) {
          setPhase("done");
          return;
        }
      }
      const data = await starter(repo);
      if (data.repo) onRepoUpdate(data.repo);
      if (isCancelled()) return;
      setPhase("verifying");
      const check = await verifyStart(repo, isCancelled);
      if (check.cancelled) return;
      if (check.runtime) onRuntime(check.runtime);
      if (check.ok) {
        setPhase("done");
        return;
      }
      nextRoundOrGiveUp(
        [...nextHistory, { command: `[app] ${op} + start`, ok: false, code: null, output: check.output || "" }],
        t("Opnieuw starten lukte nog niet.")
      );
    } catch (err) {
      if (isCancelled()) return;
      nextRoundOrGiveUp([...nextHistory, { command: `[app] ${op}`, ok: false, code: null, output: err.message }], t("{0} faalde opnieuw.", [op]));
    }
  };

  // Faalt een commando, dan meteen een nieuwe ronde: de volgende commando's
  // bouwden meestal op dat ene verder. Anders, zodra alles uitgevoerd of
  // overgeslagen is: retry.
  const settle = (nextSteps, nextHistory) => {
    setSteps(nextSteps);
    setHistory(nextHistory);
    if (nextSteps.some((step) => step.status === "failed")) {
      nextRoundOrGiveUp(nextHistory, t("Een fix-commando mislukte."));
      return;
    }
    if (nextSteps.some((step) => step.status === "pending" || step.status === "running")) return;
    retry(nextHistory);
  };

  const runStep = async (index) => {
    const step = steps[index];
    const command = step.edited.trim();
    if (!command) return;
    setSteps((items) => items.map((item, i) => (i === index ? { ...item, status: "running" } : item)));
    setPhase("running");
    try {
      const result = await autofixRun(repo, command);
      if (isCancelled()) return;
      const nextSteps = steps.map((item, i) =>
        i === index ? { ...item, status: result.ok ? "ok" : "failed", output: result.output || "" } : item
      );
      setPhase("review");
      settle(nextSteps, [...history, { command, ok: result.ok, code: result.code, output: result.output }]);
    } catch (err) {
      if (isCancelled()) return;
      setSteps((items) => items.map((item, i) => (i === index ? { ...item, status: "pending", output: err.message } : item)));
      setPhase("review");
    }
  };

  const skipStep = (index) => {
    const nextSteps = steps.map((item, i) => (i === index ? { ...item, status: "skipped" } : item));
    settle(nextSteps, [...history, { command: steps[index].edited, skipped: true }]);
  };

  const editStep = (index, value) =>
    setSteps((items) => items.map((item, i) => (i === index ? { ...item, edited: value } : item)));

  if (phase === "idle") {
    if (!repo.lastError || runtimeRunning) return null;
    return (
      <div className="autofix autofix-idle">
        <button className="autofix-go" onClick={begin} title={t("AI stelt commando's voor, jij keurt goed, daarna probeert de app zelf opnieuw")}>
          <Wand2 size={15} /> {t("Laat AI dit fixen")}
        </button>
        <span>{t("Je keurt elk commando eerst zelf goed.")}</span>
      </div>
    );
  }

  const busy = ["planning", "running", "retrying", "verifying"].includes(phase);
  const firstPending = steps.findIndex((step) => step.status === "pending");
  const lastFailure = round > 1 ? [...history].reverse().find((item) => !item.ok && !item.skipped) : null;

  return (
    <div className="autofix">
      <div className="autofix-head">
        <Wand2 size={14} /> {t("AI-fix · ronde {0}/{1}", [round, MAX_ROUNDS])}
        {plan?.provider && (
          <span>
            {plan.provider}
            {plan.model ? ` · ${plan.model}` : ""}
          </span>
        )}
        <button className="autofix-stop" onClick={stop} title={t("Stop de AI-fix")}>
          <Square size={12} /> {["done", "failed", "error"].includes(phase) ? t("Sluiten") : t("Stop")}
        </button>
      </div>

      {lastFailure && (
        <p className="autofix-prev">
          <XCircle size={13} /> {t("Vorige ronde mislukte op")} <code>{lastFailure.command}</code>
          {lastFailure.output ? ` — ${String(lastFailure.output).trim().split("\n").pop().slice(0, 160)}` : ""}
        </p>
      )}

      {phase === "planning" && (
        <p className="autofix-status">
          <Loader2 className="spin" size={14} /> {round > 1 ? t("AI zoekt een oplossing (met wat al geprobeerd werd)…") : t("AI zoekt een oplossing…")}
        </p>
      )}

      {plan && phase !== "planning" && (
        <>
          <p className="autofix-cause">
            <strong>{t("Oorzaak:")}</strong> {t(plan.cause)}
          </p>
          {plan.manual && (
            <div className="autofix-manual">
              <strong>{t("Dit moet je zelf doen:")}</strong> {plan.manual}
            </div>
          )}
          {steps.length > 0 && (
            <ol className="autofix-steps">
              {steps.map((step, index) => (
                <li className={`autofix-step ${step.status} ${step.risk === "high" ? "risky" : ""}`} key={`${round}-${index}`}>
                  {step.why && <div className="autofix-why">{step.why}</div>}
                  {step.risk === "high" && (
                    <div className="autofix-risk">
                      <AlertTriangle size={13} /> {t("Opgelet: {0}. Lees dit commando goed.", [step.riskReasons.map((reason) => t(reason)).join(", ")])}
                    </div>
                  )}
                  <div className="autofix-cmd-row">
                    <input
                      aria-label={t("Commando {0}", [index + 1])}
                      className="autofix-cmd"
                      disabled={step.status !== "pending" || busy}
                      onChange={(event) => editStep(index, event.target.value)}
                      spellCheck={false}
                      value={step.edited}
                    />
                    {step.status === "pending" && (
                      <>
                        <button
                          className="autofix-run"
                          disabled={busy || index !== firstPending}
                          onClick={() => runStep(index)}
                          title={index !== firstPending ? t("Eerst het vorige commando") : t("Voer dit commando uit in de repo-map")}
                        >
                          <Play size={13} /> {t("Uitvoeren")}
                        </button>
                        <button disabled={busy || index !== firstPending} onClick={() => skipStep(index)} title={t("Sla dit commando over")}>
                          <SkipForward size={13} />
                        </button>
                      </>
                    )}
                    {step.status === "running" && <Loader2 className="spin" size={15} />}
                    {step.status === "ok" && <CheckCircle2 className="ok" size={16} />}
                    {step.status === "failed" && <XCircle className="bad" size={16} />}
                    {step.status === "skipped" && <span className="autofix-skipped">{t("overgeslagen")}</span>}
                  </div>
                  {step.output && step.status !== "skipped" && <pre className="autofix-output">{step.output.slice(-1500)}</pre>}
                </li>
              ))}
            </ol>
          )}
          {steps.length === 0 && phase === "review" && plan.retry !== "none" && (
            <button className="autofix-go" onClick={() => retry(history)}>
              <Play size={14} /> {plan.retry === "install" ? t("Geen commando's nodig — opnieuw installeren") : t("Geen commando's nodig — opnieuw starten")}
            </button>
          )}
          {steps.length === 0 && phase === "review" && plan.retry === "none" && (
            <p className="autofix-status">{t("De AI ziet geen automatische fix. Volg de stap hierboven en klik daarna Start.")}</p>
          )}
        </>
      )}

      {phase === "retrying" && (
        <p className="autofix-status">
          <Loader2 className="spin" size={14} /> {plan?.retry === "install" ? t("Opnieuw installeren en starten…") : t("Opnieuw starten…")}
        </p>
      )}
      {phase === "verifying" && (
        <p className="autofix-status">
          <Loader2 className="spin" size={14} /> {t("Even kijken of hij blijft draaien…")}
        </p>
      )}
      {phase === "done" && (
        <p className="autofix-status good">
          <CheckCircle2 size={15} /> {t("Gefixt — de repo draait.")}
        </p>
      )}
      {(phase === "failed" || phase === "error") && (
        <div className="autofix-fail">
          <p>{message}</p>
          <button onClick={begin}>
            <Wand2 size={13} /> {t("Opnieuw beginnen")}
          </button>
        </div>
      )}
    </div>
  );
}
