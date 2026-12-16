-- #14: the instruction entry each run judged, so a regressed gate can offer the
-- last good one back (Restore button, saved through the host as the user).
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN instructions_entry_file text;
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN instructions_content text;
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN instructions_hash text;
