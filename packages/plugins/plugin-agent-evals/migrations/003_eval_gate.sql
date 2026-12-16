-- Regression gate (#14): runs record why they were queued and, for gate runs,
-- the verdict and what the plugin did about it.
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN trigger text NOT NULL DEFAULT 'manual';
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN verdict text;
ALTER TABLE plugin_agent_evals_1a9341c5d7.eval_runs ADD COLUMN action_taken text;
