# State action policy

Generated from `scripts/state-policy.mjs`. Do not edit the table manually.

| Phase | Allowed actions |
|---|---|
| PLAN | begin, design, consult, grant-implement, consult-finish, recover, status, report, archive |
| REDO | begin, decide, consult, grant-implement, consult-finish, recover, status, report, archive |
| ALTERNATIVE_REQUIRED | begin, decide, consult, grant-implement, consult-finish, recover, status, report, archive |
| TAKEOVER_REQUIRED | begin, recover, status, report, archive |
| EXECUTING | finish, auto-recover, recover, status, report, archive |
| REVIEW | review, regression, consult, delegate-review, grant-implement, consult-finish, recover, status, report, archive |
| LEAD_DECISION_REQUIRED | lead-decision, policy-approve, auto-substitute-review, delegate-review, consult-finish, recover, status, report, archive |
| DECISION_REQUIRED | decide, consult, grant-implement, consult-finish, status, report, archive |
| VERIFY | verify, regression, delegate-review, consult-finish, status, report, archive |
| RECOVERY_REQUIRED | recover, status, report, archive |
| CLOSE | init, status, report, archive |
| BLOCKED | init, status, report, archive |
| ARCHIVED | init, status, report, archive |

`consult` with mode `review` and `delegate-review` require REVIEW. `consult-finish` also requires an open consult. `init` accepts an empty repository state or a terminal phase. `decide` in REDO or ALTERNATIVE_REQUIRED only answers a question the worker of the last round asked and leaves the phase as it is. `archive` requires quiescence and any held writer token. Status and report never mutate task phase.
