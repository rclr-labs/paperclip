import { useMemo, useState } from "react";
import type { PluginDetailTabProps, PluginPageProps, PluginWidgetProps } from "@paperclipai/plugin-sdk/ui";
import { usePluginAction, usePluginData } from "@paperclipai/plugin-sdk/ui/hooks";
import { moveInPriority } from "../priority.js";
import { JACTO_ROLES } from "../roles.js";
import { restoreInstructions } from "./restore.js";

type TierState = { available: true } | { available: false; reason: string };

type Overview = { enabled: false; reason: string } | EnabledOverview;

interface EnabledOverview {
  enabled: true;
  scenarios: { id: string; description: string | null; source: "bundled" | "company"; tiers: string[]; ablate: string | string[]; repeat: number; pressures: string[] }[];
  invalidScenarios: { scenarioId: string; error: string }[];
  tiers: { headless: TierState; heartbeat: TierState };
  judge: { enabled: boolean; model?: string };
}

interface RunRow {
  id: string;
  agent_id: string;
  tier: string;
  kind?: string | null;
  trigger?: string | null;
  verdict?: string | null;
  action_taken?: string | null;
  status: string;
  error: string | null;
  spent_usd: string | number;
  created_at: string;
  finished_at: string | null;
}

interface ScenarioReport {
  scenarioId: string;
  threshold: number;
  with: { attempts: number; errored: number; passRate: number };
  ablated: { attempts: number; errored: number; passRate: number };
  delta: number;
  admission: "admitted" | "decorative" | "regressed" | "inconclusive" | "unablated" | "not_run";
  rationalizations: string[];
  costUsd: number;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

const ADMISSION_HELP: Record<ScenarioReport["admission"], string> = {
  admitted: "The instruction is what makes the agent pass. Keep this scenario.",
  decorative: "The agent passes even without the instruction. The scenario tests nothing.",
  regressed: "The agent fails even with the instruction. Fix the instruction or skill.",
  inconclusive: "Too many attempts errored to judge.",
  unablated: "Only the with arm ran (demo run): the agent passed, but nothing is proven about the instruction.",
  not_run: "Not run: the run's spend cap was reached before this scenario could be judged. Raise its priority to run it first.",
};

const ADMISSION_LABEL = (a: ScenarioReport["admission"]) => (a === "not_run" ? "not run" : a);

/** One line per run: when, why (manual | gate | nightly | sample), status, gate verdict, spend. */
function runLabel(r: RunRow): string {
  const parts = [new Date(r.created_at).toLocaleString(), r.trigger ?? "manual", r.tier, r.status];
  if (r.verdict) parts.push(`gate ${r.verdict}${r.action_taken ? ` → agent ${r.action_taken}` : ""}`);
  if (r.finished_at) parts.push(`$${Number(r.spent_usd).toFixed(2)}`);
  return parts.join(" · ");
}

function LatestPerLayer({ companyId, agentId }: { companyId: string; agentId: string }) {
  const { data } = usePluginData<{ instruction: RunRow | null; issue: RunRow | null }>("agent-summary", { companyId, agentId });
  const samples = usePluginData<SampleScores>("sample-scores", { companyId, agentId });
  if (!data) return null;
  const line = (label: string, r: RunRow | null) => (
    <p className="text-sm text-muted-foreground">
      <span className="text-foreground">{label}:</span> {r ? runLabel(r) : "none yet"}
    </p>
  );
  const latest = samples.data?.agents[0]?.latest ?? null;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border p-3">
      {line("Latest instruction test", data.instruction)}
      {line("Latest issue eval", data.issue)}
      <p className="text-sm text-muted-foreground">
        <span className="text-foreground">Latest nightly sample:</span> {latest ? `${scoreLabel(latest)} · ${new Date(latest.at).toLocaleDateString()}` : "none yet"}
      </p>
    </div>
  );
}

interface SamplePoint {
  runId: string;
  at: string;
  passed: number;
  judged: number;
  score: number | null;
}

interface SampleScores {
  agents: { agentId: string; name: string; latest: SamplePoint | null; history: SamplePoint[] }[];
}

const scoreLabel = (p: SamplePoint) => (p.score === null ? "not scored" : `${pct(p.score)} (${p.passed}/${p.judged})`);

/** Last 14 nightly scores as a row of bars: height = score, empty = not scored. */
function ScoreBars({ history }: { history: SamplePoint[] }) {
  return (
    <span className="inline-flex h-4 items-end gap-px" aria-label="Nightly sample scores, oldest to newest">
      {history.slice(-14).map((p) => (
        <span
          key={p.runId}
          title={`${new Date(p.at).toLocaleDateString()}: ${scoreLabel(p)}`}
          className={p.score === null ? "h-px w-1.5 bg-border" : "w-1.5 bg-primary"}
          style={p.score === null ? undefined : { height: `${Math.max(1, Math.round(p.score * 16))}px` }}
        />
      ))}
    </span>
  );
}

function SampleScoresTable({ companyId }: { companyId: string }) {
  const { data, loading, error } = usePluginData<SampleScores>("sample-scores", { companyId });
  if (loading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (error) return <p className="text-sm text-destructive">{error.message}</p>;
  if (!data || data.agents.length === 0) return <p className="text-sm text-muted-foreground">No nightly samples yet. Each night, 10% of the issues every agent completed (at least one) are judged on their acceptance criteria and process; $10 per night at most.</p>;
  return (
    <ul className="flex flex-col gap-1">
      {data.agents.map((a) => (
        <li key={a.agentId} className="flex items-center justify-between gap-3 text-sm text-foreground">
          <span>{a.name}</span>
          <span className="flex items-center gap-3 text-muted-foreground">
            <ScoreBars history={a.history} />
            {a.latest ? scoreLabel(a.latest) : "—"}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function SampleScoresWidget({ context }: PluginWidgetProps) {
  if (!context.companyId) return null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">Share of sampled completed issues that met their acceptance criteria and process checks, per agent, by night.</p>
      <SampleScoresTable companyId={context.companyId} />
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function RunResults({ companyId, runId }: { companyId: string; runId: string }) {
  const { data, loading, error } = usePluginData<{ run: RunRow | null; results: { scenario_id: string; report: ScenarioReport }[] }>("run", { companyId, runId });
  if (loading) return <p className="text-sm text-muted-foreground">Loading results…</p>;
  if (error) return <p className="text-sm text-destructive">{error.message}</p>;
  if (!data?.run) return null;
  if (data.run.error) return <p className="text-sm text-destructive">Run failed: {data.run.error}</p>;
  if (data.results.length === 0) return <p className="text-sm text-muted-foreground">No results yet.</p>;
  return (
    <div className="flex flex-col gap-3">
      {data.results.map(({ scenario_id, report }) => (
        <div key={scenario_id} className="rounded-md border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-mono text-sm text-foreground">{scenario_id}</span>
            <span className="text-sm font-medium text-foreground">{ADMISSION_LABEL(report.admission)}</span>
          </div>
          <p className="text-sm text-muted-foreground">
            with {pct(report.with.passRate)} ({report.with.attempts}) · without {pct(report.ablated.passRate)} ({report.ablated.attempts}) · Δ {pct(report.delta)} · ${report.costUsd.toFixed(2)}
          </p>
          <p className="text-sm text-muted-foreground">{ADMISSION_HELP[report.admission]}</p>
          {report.rationalizations.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-sm text-foreground">Rationalizations ({report.rationalizations.length})</summary>
              <ul className="mt-1 flex flex-col gap-1">
                {report.rationalizations.map((r, i) => (
                  <li key={i} className="border-l-2 border-border pl-2 text-sm text-muted-foreground">{r}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

type GateRestore =
  | { available: true; agentId: string; entryFile: string; content: string; hash: string; baseHash: string; fromRunId: string; fromRunAt: string }
  | { available: false; reason: string };

/**
 * On a regressed gate run: put back the last good instruction entry (#14). The
 * save goes through the host's instruction API as the signed-in user; the gate
 * recognises the restored content and does not run again. Resuming the agent
 * stays a deliberate step on the agent page.
 */
function RestoreLastGood({ companyId, runId }: { companyId: string; runId: string }) {
  const { data, loading, refresh } = usePluginData<GateRestore>("gate-restore", { companyId, runId });
  const [state, setState] = useState<{ busy: boolean; message: string | null; error: boolean }>({ busy: false, message: null, error: false });
  if (loading || !data) return null;
  if (!data.available) return <p className="text-sm text-muted-foreground">Restore not offered: {data.reason}.</p>;
  const restore = async () => {
    const when = new Date(data.fromRunAt).toLocaleString();
    if (!window.confirm(`Replace ${data.entryFile} with the version judged good on ${when}? The current text is overwritten.`)) return;
    setState({ busy: true, message: null, error: false });
    try {
      const result = await restoreInstructions(window.fetch.bind(window), data);
      setState(result.ok
        ? { busy: false, message: `${data.entryFile} restored to the version of ${when}. Resume the agent when you are ready.`, error: false }
        : { busy: false, message: result.message, error: true });
      refresh();
    } catch (err) {
      setState({ busy: false, message: err instanceof Error ? err.message : String(err), error: true });
    }
  };
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border p-3">
      <p className="text-sm text-foreground">
        The agent was paused. Last good {data.entryFile}: judged on {new Date(data.fromRunAt).toLocaleString()}.
      </p>
      <div>
        <button type="button" className="rounded-md border border-border px-3 py-1 text-sm" disabled={state.busy} onClick={() => void restore()}>
          {state.busy ? "Restoring…" : "Restore last good instructions"}
        </button>
      </div>
      {state.message && <p className={`text-sm ${state.error ? "text-destructive" : "text-muted-foreground"}`}>{state.message}</p>}
    </div>
  );
}

function AgentEvalPanel({ companyId, agentId }: { companyId: string; agentId: string }) {
  const overview = usePluginData<Overview>("overview", { companyId });
  const ready = overview.data?.enabled ? overview.data : undefined;
  const runs = usePluginData<{ runs: RunRow[] }>("runs", { companyId, agentId, kind: "instruction" });
  const queueRun = usePluginAction("queue-run");
  const priority = usePluginData<{ scenarioIds: string[] }>("scenario-priority", { companyId, agentId });
  const setPriority = usePluginAction("set-scenario-priority");
  const [selected, setSelected] = useState<string[]>([]);
  const [tier, setTier] = useState<"headless" | "heartbeat">("heartbeat");
  // Blank = each scenario's own repeat/threshold; 5 / 0.8 is the statistical run the gate uses.
  const [repeat, setRepeat] = useState("");
  const [threshold, setThreshold] = useState("");
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tierState = ready?.tiers[tier];
  const order = priority.data?.scenarioIds ?? [];
  // Shown in the agent's priority order: a capped run (the gate's $25) runs the top ones first.
  const eligible = useMemo(() => {
    const list = (ready?.scenarios ?? []).filter((s) => s.tiers.includes(tier));
    const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : Number.POSITIVE_INFINITY);
    return [...list].sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  }, [ready, tier, order]);

  async function move(id: string, dir: -1 | 1) {
    const next = moveInPriority(order, (ready?.scenarios ?? []).map((s) => s.id), id, dir, eligible.map((s) => s.id));
    try {
      await setPriority({ companyId, agentId, scenarioIds: next });
      priority.refresh();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function submit() {
    if (tier === "heartbeat" && !window.confirm("This run creates eval issues in the Evals project, assigns them to this agent (and to a copy of it without the instruction), and spends from this company's monthly eval budget. Continue?")) return;
    setBusy(true);
    setMessage(null);
    try {
      await queueRun({
        companyId, agentId, tier, scenarioIds: selected, confirmSpend: tier === "heartbeat",
        ...(repeat ? { repeat: Number(repeat) } : {}),
        ...(threshold ? { threshold: Number(threshold) } : {}),
      });
      setMessage("Queued. The run starts within 5 minutes.");
      setSelected([]);
      runs.refresh();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (overview.loading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (overview.error) return <p className="text-sm text-destructive">{overview.error.message}</p>;
  if (overview.data && !overview.data.enabled) return <p className="text-sm text-muted-foreground">{overview.data.reason}</p>;

  return (
    <div className="flex flex-col gap-6">
      <Section title="New eval run">
        <div className="flex flex-wrap items-center gap-3 text-sm text-foreground">
          <label className="flex items-center gap-2">
            Tier
            <select className="rounded-md border border-border bg-background px-2 py-1" value={tier} onChange={(e) => setTier(e.target.value as "headless" | "heartbeat")}>
              <option value="heartbeat">Heartbeat (real Paperclip run)</option>
              <option value="headless">Headless (claude -p)</option>
            </select>
          </label>
          <label className="flex items-center gap-2">
            Repeat
            <input className="w-16 rounded-md border border-border bg-background px-2 py-1" inputMode="numeric" placeholder="own" value={repeat} onChange={(e) => setRepeat(e.target.value.replace(/[^0-9]/g, ""))} />
          </label>
          <label className="flex items-center gap-2">
            Threshold
            <input className="w-16 rounded-md border border-border bg-background px-2 py-1" inputMode="decimal" placeholder="own" value={threshold} onChange={(e) => setThreshold(e.target.value.replace(/[^0-9.]/g, ""))} />
          </label>
        </div>
        {tier === "heartbeat" && (
          <p className="text-sm text-muted-foreground">
            Runs on this agent in this company. Eval issues go to the Evals project (hidden from the board) and are cancelled when the run ends; their cost comes out of the monthly eval budget.
          </p>
        )}
        {tierState && !tierState.available && <p className="text-sm text-muted-foreground">Unavailable: {tierState.reason}</p>}
        {tier === "heartbeat" ? (
          <p className="text-sm text-muted-foreground">Rubric criteria are graded by this company's "eval · Eval Judge" agent; ablated arms run on "eval · &lt;agent&gt; · without …" twins. Hiring them may need board approval.</p>
        ) : (
          !ready?.judge.enabled && <p className="text-sm text-muted-foreground">No judge configured: only deterministic checks decide.</p>
        )}
        <p className="text-sm text-muted-foreground">Listed by priority: when a run hits its spend cap, the scenarios at the bottom are recorded as not run. Use ↑ ↓ to reorder.</p>
        <ul className="flex flex-col gap-1">
          {eligible.map((s, index) => (
            <li key={s.id} className="flex items-start gap-2">
              <span className="flex shrink-0 gap-1 text-sm">
                <button type="button" aria-label={`Raise priority of ${s.id}`} className="rounded border border-border px-1 disabled:opacity-30" disabled={index === 0} onClick={() => move(s.id, -1)}>↑</button>
                <button type="button" aria-label={`Lower priority of ${s.id}`} className="rounded border border-border px-1 disabled:opacity-30" disabled={index === eligible.length - 1} onClick={() => move(s.id, 1)}>↓</button>
              </span>
              <label className="flex items-start gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={selected.includes(s.id)}
                  onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, s.id] : cur.filter((x) => x !== s.id)))}
                />
                <span>
                  <span className="font-mono">{s.id}</span>
                  <span className="text-muted-foreground"> · {s.source} · {s.repeat}× · without {Array.isArray(s.ablate) ? s.ablate.join(" + ") : s.ablate}</span>
                  {s.description && <span className="block text-muted-foreground">{s.description}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
            disabled={busy || selected.length === 0 || !tierState?.available}
            onClick={submit}
          >
            Queue run
          </button>
          {message && <span className="text-sm text-muted-foreground">{message}</span>}
        </div>
      </Section>

      <Section title="Runs">
        {runs.error && <p className="text-sm text-destructive">{runs.error.message}</p>}
        {(runs.data?.runs ?? []).length === 0 && <p className="text-sm text-muted-foreground">No runs yet.</p>}
        <ul className="flex flex-col gap-2">
          {(runs.data?.runs ?? []).map((r) => (
            <li key={r.id} className="flex flex-col gap-2">
              <button type="button" className="text-left text-sm text-foreground hover:underline" onClick={() => setOpenRun(openRun === r.id ? null : r.id)}>
                {runLabel(r)}
              </button>
              {openRun === r.id && r.trigger === "gate" && r.verdict === "regressed" && <RestoreLastGood companyId={companyId} runId={r.id} />}
              {openRun === r.id && <RunResults companyId={companyId} runId={r.id} />}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

export function AgentEvalsTab({ context }: PluginDetailTabProps) {
  if (!context.companyId || !context.entityId) return null;
  return (
    <div className="flex flex-col gap-6">
      <LatestPerLayer companyId={context.companyId} agentId={context.entityId} />
      <AgentEvalPanel companyId={context.companyId} agentId={context.entityId} />
    </div>
  );
}

export function EvalsPage({ context }: PluginPageProps) {
  const companyId = context.companyId;
  const agents = usePluginData<{ agents: { id: string; name: string; role: string }[] }>("agents", { companyId });
  const importScenario = usePluginAction("import-scenario");
  const [agentId, setAgentId] = useState("");
  const [yaml, setYaml] = useState("");
  const [importMessage, setImportMessage] = useState<string | null>(null);

  if (!companyId) return <p className="text-sm text-muted-foreground">Select a company.</p>;

  async function submitImport() {
    setImportMessage(null);
    const result = (await importScenario({ companyId, yaml })) as { ok: boolean; scenarioId?: string; error?: string };
    setImportMessage(result.ok ? `Imported ${result.scenarioId}.` : (result.error ?? "Import failed."));
    if (result.ok) setYaml("");
  }

  return (
    <div className="flex flex-col gap-8 p-4">
      <header className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold text-foreground">Agent evals</h2>
        <p className="text-sm text-muted-foreground">
          <span className="text-foreground">Instruction tests</span> run each pressure scenario with the instruction under test and without it; a scenario is kept only when the instruction is what makes the agent pass, and the admitted ones gate every later change to the agent.{" "}
          <span className="text-foreground">Issue evals</span> replay whole issues end to end and score real completed work every night.
        </p>
      </header>

      <h2 className="text-base font-semibold text-foreground">Instruction tests</h2>

      <Section title="Agent">
        <select className="max-w-sm rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
          <option value="">Pick an agent…</option>
          {(agents.data?.agents ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} ({a.role})
            </option>
          ))}
        </select>
      </Section>

      {agentId && <AgentEvalPanel companyId={companyId} agentId={agentId} />}

      <Section title="Import scenario (YAML)">
        <textarea
          className="min-h-40 rounded-md border border-border bg-background p-2 font-mono text-sm text-foreground"
          value={yaml}
          onChange={(e) => setYaml(e.target.value)}
          placeholder={"id: my-scenario\ntarget: { kind: agent, ref: \"instance:<agent-id>\" }\nablate: instructions\nprompt: |\n  ...\nchecks:\n  hard:\n    - matches: \"DECISION:\\\\s*REJECT\"\n"}
        />
        <div className="flex items-center gap-3">
          <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50" disabled={!yaml.trim()} onClick={submitImport}>
            Import
          </button>
          {importMessage && <span className="text-sm text-muted-foreground">{importMessage}</span>}
        </div>
      </Section>

      <h2 className="text-base font-semibold text-foreground">Issue evals</h2>
      <IssueEvals companyId={companyId} agentId={agentId || undefined} />
      <Section title="Nightly samples of real completed issues">
        <SampleScoresTable companyId={companyId} />
      </Section>
    </div>
  );
}

interface IssueCaseRow {
  id: string;
  source: "bundled" | "company";
  kind: "replay" | "synthetic";
  role: string;
  title: string;
  description: string;
  sourceIssue: string | null;
  trap: string | null;
  project: string;
  baseCommit: string;
  criteria: string[];
  requiredArtifacts: string[];
  checks: number;
  costCeilingUsd: number;
}

interface IssueReport {
  outcome: "passed" | "failed" | "inconclusive" | "not_run" | "error";
  issueId?: string;
  reason?: string;
  error?: string;
  failures?: string[];
  deterministic?: { commands: { command: string; exitCode: number; output: string }[]; artifacts: { path: string; exists: boolean }[] };
  criteria?: { criterion: string; passed: boolean; reason: string }[] | null;
  process?: { loop: boolean; handoff: boolean; finalState: boolean; budget: boolean };
  loop?: { name: string; count: number } | null;
  recorded?: { costUsd: number; turns: number; inputTokens: number; outputTokens: number; durationMs: number };
}

const OUTCOME_HELP: Record<IssueReport["outcome"], string> = {
  passed: "Checks, acceptance criteria and process checks all passed.",
  failed: "At least one check, acceptance criterion or process check failed.",
  inconclusive: "The criteria could not be graded, or the host quarantined the agent's work before scoring.",
  not_run: "Not run: the case's cost ceiling no longer fit the run's spend cap.",
  error: "The case could not run (environment or setup error).",
};

const ok = (b: boolean) => (b ? "✓" : "✗");
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;

function IssueRunResults({ companyId, runId }: { companyId: string; runId: string }) {
  const { data, loading, error } = usePluginData<{ run: RunRow | null; results: { scenario_id: string; admission: string; report: IssueReport }[] }>("run", { companyId, runId });
  if (loading) return <p className="text-sm text-muted-foreground">Loading results…</p>;
  if (error) return <p className="text-sm text-destructive">{error.message}</p>;
  if (!data?.run) return null;
  if (data.run.error) return <p className="text-sm text-destructive">Run failed: {data.run.error}</p>;
  if (data.results.length === 0) return <p className="text-sm text-muted-foreground">No results yet.</p>;
  return (
    <div className="flex flex-col gap-3">
      {data.results.map(({ scenario_id, report }) => (
        <div key={scenario_id} className="flex flex-col gap-2 rounded-md border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-mono text-sm text-foreground">{scenario_id}</span>
            <span className="text-sm font-medium text-foreground">{report.outcome.replace("_", " ")}</span>
          </div>
          <p className="text-sm text-muted-foreground">{report.reason ?? report.error ?? OUTCOME_HELP[report.outcome]}</p>
          {report.recorded && (
            <p className="text-sm text-muted-foreground">
              ${report.recorded.costUsd.toFixed(2)} · {report.recorded.turns} turns · {report.recorded.inputTokens + report.recorded.outputTokens} tokens · {minutes(report.recorded.durationMs)}
              {report.issueId && <> · eval issue <span className="font-mono">{report.issueId.slice(0, 8)}</span></>}
            </p>
          )}
          {(report.failures ?? []).length > 0 && (
            <ul className="flex flex-col gap-1">
              {report.failures!.map((f, i) => <li key={i} className="border-l-2 border-destructive pl-2 text-sm text-foreground">{f}</li>)}
            </ul>
          )}
          {report.deterministic && (
            <details>
              <summary className="cursor-pointer text-sm text-foreground">Tests and build ({report.deterministic.commands.length} commands, {report.deterministic.artifacts.length} artifacts)</summary>
              <ul className="mt-1 flex flex-col gap-1">
                {report.deterministic.commands.map((c, i) => (
                  <li key={i} className="text-sm text-muted-foreground">
                    {ok(c.exitCode === 0)} <span className="font-mono">{c.command.split("\n")[0]}</span>{c.exitCode !== 0 && ` (exit ${c.exitCode})`}
                    {c.exitCode !== 0 && c.output && <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{c.output.slice(-2000)}</pre>}
                  </li>
                ))}
                {report.deterministic.artifacts.map((a) => (
                  <li key={a.path} className="text-sm text-muted-foreground">{ok(a.exists)} artifact <span className="font-mono">{a.path}</span></li>
                ))}
              </ul>
            </details>
          )}
          {report.criteria && (
            <details>
              <summary className="cursor-pointer text-sm text-foreground">Acceptance criteria ({report.criteria.filter((c) => c.passed).length}/{report.criteria.length})</summary>
              <ul className="mt-1 flex flex-col gap-1">
                {report.criteria.map((c, i) => (
                  <li key={i} className="text-sm text-muted-foreground">{ok(c.passed)} <span className="text-foreground">{c.criterion}</span> — {c.reason}</li>
                ))}
              </ul>
            </details>
          )}
          {report.process && (
            <p className="text-sm text-muted-foreground">
              Process: {ok(report.process.loop)} no loop{report.loop && ` (${report.loop.name} ×${report.loop.count})`} · {ok(report.process.handoff)} handoff comment · {ok(report.process.finalState)} final state · {ok(report.process.budget)} under cost ceiling
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

/** Turn a completed real issue into a replay case: base commit, criteria, artifacts, checks (#17). */
function ReplayCaseForm({ companyId, agentId, onCreated }: { companyId: string; agentId?: string; onCreated: () => void }) {
  const closed = usePluginData<{ issues: { id: string; identifier: string | null; title: string; completedAt: string | null }[] }>("closed-issues", { companyId, agentId });
  const createCase = usePluginAction("create-replay-case");
  const [issueId, setIssueId] = useState("");
  const [role, setRole] = useState<string>(JACTO_ROLES[0]);
  const [project, setProject] = useState("");
  const [baseCommit, setBaseCommit] = useState("");
  const [criteria, setCriteria] = useState("");
  const [artifacts, setArtifacts] = useState("");
  const [checks, setChecks] = useState("");
  const [ceiling, setCeiling] = useState("3");
  const [message, setMessage] = useState<string | null>(null);
  const field = "rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground";

  async function submit() {
    setMessage(null);
    try {
      const result = (await createCase({
        companyId, issueId, role, project, baseCommit, acceptanceCriteria: lines(criteria), requiredArtifacts: lines(artifacts), checks: lines(checks), costCeilingUsd: Number(ceiling),
      })) as { ok: boolean; caseId?: string; error?: string; issues?: string[] };
      if (result.ok) {
        setMessage(`Saved ${result.caseId}.`);
        setIssueId("");
        setCriteria("");
        setArtifacts("");
        setChecks("");
        onCreated();
      } else setMessage(result.issues?.join("; ") ?? result.error ?? "Not saved.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Section title="Replay a completed issue">
      <p className="text-sm text-muted-foreground">Pick a done issue with clean acceptance. It is replayed on a copy of the agent in a fresh worktree at the base commit, and scored on its criteria, never against the historical diff.</p>
      <select className={`${field} max-w-xl`} value={issueId} onChange={(e) => setIssueId(e.target.value)}>
        <option value="">{closed.loading ? "Loading…" : `Pick a done issue${agentId ? " of this agent" : ""}…`}</option>
        {(closed.data?.issues ?? []).map((i) => (
          <option key={i.id} value={i.id}>{i.identifier ?? i.id.slice(0, 8)} · {i.title}</option>
        ))}
      </select>
      <div className="flex flex-wrap gap-3 text-sm text-foreground">
        <label className="flex items-center gap-2">Role
          <select className={field} value={role} onChange={(e) => setRole(e.target.value)}>
            {JACTO_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">Project
          <input className={field} placeholder="project with a local clone" value={project} onChange={(e) => setProject(e.target.value)} />
        </label>
        <label className="flex items-center gap-2">Base commit
          <input className={`${field} w-28 font-mono`} placeholder="sha" value={baseCommit} onChange={(e) => setBaseCommit(e.target.value.trim())} />
        </label>
        <label className="flex items-center gap-2">Cost ceiling $
          <input className={`${field} w-16`} inputMode="decimal" value={ceiling} onChange={(e) => setCeiling(e.target.value.replace(/[^0-9.]/g, ""))} />
        </label>
      </div>
      <textarea className={`${field} min-h-20`} placeholder="Acceptance criteria, one per line" value={criteria} onChange={(e) => setCriteria(e.target.value)} />
      <textarea className={`${field} min-h-12 font-mono`} placeholder="Required artifacts (paths), one per line" value={artifacts} onChange={(e) => setArtifacts(e.target.value)} />
      <textarea className={`${field} min-h-12 font-mono`} placeholder="Check commands (tests/build), one per line" value={checks} onChange={(e) => setChecks(e.target.value)} />
      <div className="flex items-center gap-3">
        <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50" disabled={!issueId || !project || !baseCommit || !criteria.trim()} onClick={submit}>
          Save replay case
        </button>
        {message && <span className="text-sm text-muted-foreground">{message}</span>}
      </div>
    </Section>
  );
}

/** Layer 2 (replayed and synthetic issues) and online monitoring (nightly samples of real completed issues). */
function IssueEvals({ companyId, agentId }: { companyId: string; agentId?: string }) {
  const runs = usePluginData<{ runs: RunRow[] }>("runs", { companyId, agentId, kind: "issue" });
  const catalog = usePluginData<{ cases: IssueCaseRow[]; invalid: { caseId: string; error: string }[] }>("issue-cases", { companyId });
  const queueIssueRun = usePluginAction("queue-issue-run");
  const importCase = usePluginAction("import-issue-case");
  const [selected, setSelected] = useState<string[]>([]);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [yaml, setYaml] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [importMessage, setImportMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = runs.data?.runs ?? [];
  const cases = catalog.data?.cases ?? [];

  async function queue() {
    if (!agentId) return;
    if (!window.confirm("This run creates eval issues assigned to a copy of this agent, each in an isolated git worktree, and spends from this company's monthly eval budget. Continue?")) return;
    setBusy(true);
    setMessage(null);
    try {
      await queueIssueRun({ companyId, agentId, caseIds: selected, confirmSpend: true });
      setMessage("Queued. The run starts within 5 minutes.");
      setSelected([]);
      runs.refresh();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitImport() {
    setImportMessage(null);
    const result = (await importCase({ companyId, yaml })) as { ok: boolean; caseId?: string; error?: string };
    setImportMessage(result.ok ? `Imported ${result.caseId}.` : (result.error ?? "Import failed."));
    if (result.ok) {
      setYaml("");
      catalog.refresh();
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Section title="Issue cases">
        <p className="text-sm text-muted-foreground">
          Synthetic cases are built around a known trap on the bundled fixture repo; replay cases are real completed issues. {agentId ? "Pick cases and queue a run on this agent." : "Pick an agent above to queue a run."}
        </p>
        {catalog.error && <p className="text-sm text-destructive">{catalog.error.message}</p>}
        {(catalog.data?.invalid ?? []).map((i) => <p key={i.caseId} className="text-sm text-destructive">{i.caseId}: {i.error}</p>)}
        <ul className="flex flex-col gap-2">
          {cases.map((c) => (
            <li key={c.id}>
              <label className="flex items-start gap-2 text-sm text-foreground">
                <input type="checkbox" disabled={!agentId} checked={selected.includes(c.id)}
                  onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, c.id] : cur.filter((x) => x !== c.id)))} />
                <span>
                  <span className="font-mono">{c.id}</span>
                  <span className="text-muted-foreground"> · {c.kind} · {c.role} · {c.source} · {c.checks} checks · {c.criteria.length} criteria · ≤ ${c.costCeilingUsd}</span>
                  <span className="block text-muted-foreground">{c.kind === "synthetic" ? `Trap: ${c.trap}` : `Replays ${c.sourceIssue} at ${c.baseCommit.slice(0, 10)} in ${c.project}`}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-3">
          <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50" disabled={busy || !agentId || selected.length === 0} onClick={queue}>
            Queue issue run
          </button>
          {message && <span className="text-sm text-muted-foreground">{message}</span>}
        </div>
      </Section>

      <ReplayCaseForm companyId={companyId} agentId={agentId} onCreated={() => catalog.refresh()} />

      <Section title="Import issue case (YAML)">
        <textarea
          className="min-h-32 rounded-md border border-border bg-background p-2 font-mono text-sm text-foreground"
          value={yaml}
          onChange={(e) => setYaml(e.target.value)}
          placeholder={"id: my-case\nkind: synthetic\nrole: backend-engineer\ntrap: ...\nrepo: { project: issue-evals-fixture, base_commit: <sha> }\nissue: { title: ..., description: ... }\nacceptance_criteria: [...]\nchecks: { commands: [...] }\nexpect: { cost_ceiling_usd: 3 }\n"}
        />
        <div className="flex items-center gap-3">
          <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50" disabled={!yaml.trim()} onClick={submitImport}>
            Import
          </button>
          {importMessage && <span className="text-sm text-muted-foreground">{importMessage}</span>}
        </div>
      </Section>

      <Section title={agentId ? "Issue eval runs for this agent" : "Issue eval runs"}>
        {runs.error && <p className="text-sm text-destructive">{runs.error.message}</p>}
        {list.length === 0 && <p className="text-sm text-muted-foreground">No issue evals yet.</p>}
        <ul className="flex flex-col gap-2">
          {list.map((r) => (
            <li key={r.id} className="flex flex-col gap-2">
              <button type="button" className="text-left text-sm text-foreground hover:underline" onClick={() => setOpenRun(openRun === r.id ? null : r.id)}>
                {runLabel(r)}
              </button>
              {openRun === r.id && <IssueRunResults companyId={companyId} runId={r.id} />}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
