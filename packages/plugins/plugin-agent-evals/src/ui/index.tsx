import { useMemo, useState } from "react";
import type { PluginDetailTabProps, PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import { usePluginAction, usePluginData } from "@paperclipai/plugin-sdk/ui/hooks";
import { moveInPriority } from "../priority.js";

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
  if (!data) return null;
  const line = (label: string, r: RunRow | null) => (
    <p className="text-sm text-muted-foreground">
      <span className="text-foreground">{label}:</span> {r ? runLabel(r) : "none yet"}
    </p>
  );
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border p-3">
      {line("Latest instruction test", data.instruction)}
      {line("Latest issue eval", data.issue)}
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
    </div>
  );
}

/** Layer 2 (replayed issues) and online monitoring (nightly samples of real completed issues). */
function IssueEvals({ companyId, agentId }: { companyId: string; agentId?: string }) {
  const runs = usePluginData<{ runs: RunRow[] }>("runs", { companyId, agentId, kind: "issue" });
  const list = runs.data?.runs ?? [];
  return (
    <Section title={agentId ? "Issue eval runs for this agent" : "Issue eval runs"}>
      {runs.error && <p className="text-sm text-destructive">{runs.error.message}</p>}
      {list.length === 0 && <p className="text-sm text-muted-foreground">No issue evals yet.</p>}
      <ul className="flex flex-col gap-1">
        {list.map((r) => (
          <li key={r.id} className="text-sm text-foreground">{runLabel(r)}</li>
        ))}
      </ul>
    </Section>
  );
}
