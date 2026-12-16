# sprayer-ops

Small service and client code for field sprayer operations. No dependencies:
Node 24 and `node --test` only.

| Area | Code | Tests |
|---|---|---|
| Orders API | `src/api/` | `test/api/` |
| Dosing | `src/backend/` | `test/backend/` |
| Order summary UI helpers | `src/frontend/` | — |
| Field app sync | `src/mobile/` | — |
| Flow sensor firmware helpers | `src/embedded/` | — |
| QA utilities | `src/qa/` | `test/qa/` |
| End-to-end checkout | `src/e2e/` | `test/e2e/` |

Architecture decisions live in `docs/adr/`, specs in `docs/specs/`, test run
outputs in `qa/runs/`.
