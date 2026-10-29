# Launch liveness and caller recovery

## Decision

| ID | Decision |
| --- | --- |
| D8.29 | MAN-2: Herdr launch is detached from the caller; a durable launch pump observes the exact pane/name and settles the launch. Schema v6 records the attempt process identity so a same-session reload can adopt its attempt and a dead process can be reaped with audit. A caller deadline can no longer strand a successful launch or lose the binding silently. |

## Launch path

1. The team, members, creation intent, launch rows and provisioned pane/tab are
   written before any external spawn.
2. The real launcher starts `herdr agent start` as a **detached, unreferenced
   child**, returns status `launching`, and does not parse its output.
3. The caller returns immediately with launch rows in `launching`.
4. The `LaunchPump` runs on activation, on agent settle and once per second.
   It asks Herdr for the exact `name` + `pane` pair:
   - observed: settle `launched` and reconcile the intent;
   - no observation after `profile.timeoutMs + 5s`: settle `uncertain`;
   - still absent after another grace period: settle `failed`;
   - a `requested` row with no recorded pane and no `claimed_at` ages to
     `failed` after the deadline; a claimed row gets `2 × grace` before failing,
     and a requested row with a recorded pane is left to its owner.
   A Herdr read failure leaves the row unchanged for the next tick.
5. `team.reconcile` remains the manual path for an exact observed identity. A
   success may correct an inferred failure; a definite failure cannot.

Every settle is a compare-and-set on the state the observer read. A stale pump
tick or a competing session cannot overwrite a completed manual reconcile. The
tool call never waits for the profile's runtime timeout; short pane-provisioning
Herdr reads remain synchronous and bounded. If the caller is killed, the
detached Herdr process and durable launch record survive; the next active session
resumes observation. If the pane never starts, the intent is settled without an
operator guessing.

## Attempt recovery

Schema v6 adds nullable `attempts.pid`/`attempts.pid_started_at` and launch
`failure_source`/`claimed_at`. The launch columns distinguish an inferred pump
failure from a definite spawn/provisioning/operator failure and protect an
in-flight per-row claim.

- On bind, a live attempt with the **same session** is adopted and its
  `pid`/`pid_started_at` are refreshed: an extension reload keeps its binding
  and does not create a second attempt. Another live process holding the same
  session is `CONFLICT`.
- A live attempt with a different session is reaped only when its recorded
  process is definitively absent or its process start identity differs. The
  release is appended to `releases` with `released_by=startup-reaper`.
- A different live process remains `CONFLICT`; peers cannot steal an attempt.
- `releaseAttemptAtRoot` is the operator recovery path before Store/schema
  migration; it ends one exact attempt with the same audit.
- Process identity is checked through Linux `/proc`; unknown platforms fail
  closed and retain the operator-only release path.

## Boundaries

- The launch pump runs only for the current policy generation; an old Store
  cannot mutate launches after a rebind.
- Retries never duplicate a `launching`, `uncertain` or `launched` row.
- A launch row is never silently marked launched without an exact name+pane
  observation; `launching` does not populate the observed columns.
- Pane ownership remains in `provisioned_panes`, so `team.retire` still closes
  only Manifold-provisioned panes and tabs.
- Manual `team.reconcile` remains valid for both successful and failed outcomes;
  inferred pump failures can be corrected, definite failures cannot.
- The pump performs a bounded synchronous `herdr agent list` when work is
  pending. A persistent Herdr read failure leaves `launching`/`uncertain` rows
  pending until a read succeeds or an operator reconciles; it never invents a
  failed or launched state. `requested` rows age without a Herdr read.

## Acceptance

- `tests/launch-environment.test.ts`: detached launch returns `launching`;
  observation settles `launched`; absent launch becomes `uncertain` then
  `failed`; stale-pump CAS, inferred-failure repair, definite-failure refusal and
  multi-row claiming are covered; fake spawn asserts no blocking child result;
  real launcher seam observes exact pane/name.
- `tests/attempt-recovery.test.ts`: same-session adoption with pid refresh,
  dead-process reaping with audit, live-process conflict, and raw release of a
  stranded v5 attempt before migration.
- `tests/launch-environment.test.ts`: stale-tick versus manual reconcile,
  inferred-failure correction, and `requested`-row self-healing.
- `tests/launch-pump.test.ts`: observation retry, change reporting and clean
  start/stop. Existing `creation-3c` / `provision-3e` reconcile paths remain green.

A runtime probe used a fake Herdr executable that slept for two seconds; `launch`
returned `launching` in 10 ms and the child completed after the caller exited.
Real Herdr probes in disposable `/tmp` roots then showed: `team.compose launch:true`
returned in 81 ms with `launching`, the pump settled the observed pane `launched`;
and after the caller was killed immediately, the detached worker's own pump
settled its row while a new Store process reaped the dead caller's attempt with a
`startup-reaper` audit. Limitations: the live caller was a Node Store process, not
Fabric; one worker, no active assignment and no Manifold-managed team launch.
