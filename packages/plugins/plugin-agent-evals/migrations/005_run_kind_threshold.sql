-- #15: gate runs and statistical re-runs judge at their own threshold (0.8),
-- not the scenario's admission threshold.
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN threshold_override numeric;
-- #23: instruction tests (layer 1) and issue evals (layer 2) share the runs table.
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN kind text NOT NULL DEFAULT 'instruction';
