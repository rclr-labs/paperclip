-- Scenario priority per agent (#15): a capped run (the gate's $25) spends on the
-- highest-priority scenarios first; the rest are recorded as not run.
CREATE TABLE plugin_agent_evals_1a9341c5d7.scenario_priorities (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  scenario_id text NOT NULL,
  position integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, agent_id, scenario_id)
);
