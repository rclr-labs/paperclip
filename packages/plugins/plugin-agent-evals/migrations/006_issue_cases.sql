-- Layer-2 dataset (#17, #18): issue cases a company imported (replayed real
-- issues and synthetic trap issues). Results go to eval_results with the case
-- id as scenario_id and the outcome as admission, on runs of kind 'issue'.
CREATE TABLE plugin_agent_evals_1a9341c5d7.issue_cases (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  case_id text NOT NULL,
  yaml text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, case_id)
);
