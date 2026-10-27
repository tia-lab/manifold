# Research-profile evidence

## Initial preparation (before owner-authorized launch)

Scope: prepare an inactive project-local research preset; no policy activation,
external-framework installation, external-repository execution or live research launch.

- Profile: `.pi/manifold/profiles/research.json`; current engineering identities
  and template retained, eight researchers including sole author `research-1`.
- Workflow: `.pi/manifold/profiles/research/SKILL.md`; evidence, peer challenge,
  concrete Manifold value, licensing/cost/risks and one report with an exclusive
  author assignment. This is conduct guidance, not a filesystem sandbox or a
  task-kind-to-assignee ACL. The lead must assign synthesis only to the author.
- Executed checks: `tests/research-profile.test.ts` covers schema/expansion,
  membership, directed peer/lead routing and denied cross-team routes,
  role permissions, launch arguments and pure two-page 2x2 planning.
- `node --test tests/research-profile.test.ts tests/profile-schema.test.ts tests/provision-3e.test.ts`: 29/29 passed.
- Initial `npm run check` exposed TS7022 in the new test's inferred permission
  binding. An explicit existing `TeamsBlueprint` type fixed it without a profile change.
- After that correction: `node --test tests/research-profile.test.ts` passed 5/5;
  `npm run check` passed strict TypeScript and the 700-line checks.
- `git diff --check` passed; active project/profile files have no diff.
- Owner correction: borrow research discipline, not the Occam framework. Removed
  the external skill launch argument, tool/core prerequisites and setup blocker.
  The standalone skill defines four elimination gates and a survivor-only report;
  rejection/defer evidence stays in coordination records. Regression expectations
  now check those requirements and reject Occam references in the launch profile.
- Correction validation: `node --test tests/research-profile.test.ts` passed 5/5;
  `npm run check` and `git diff --check` passed. Active project/profile files
  remain unchanged (`git diff --exit-code` passed for both paths).
- Unverified: live eight-worker launch, simultaneous engineering/research work
  and actual report quality. No Occam compliance is claimed or required.
- `project.json` and the active `manifold.json` are not modified. Catalog
  registration and supported switch/rebind require the documented safe boundary.

## Owner-authorized live launch

- After the owner requested launch and reloaded the lead, supported profile status
  showed zero live attempts, assignments, claims, pending launches, expectations
  and pending messages. Registered `research` in `project.json`, preserving the
  original `manifold` profile, and ran `runProfileCommand(..., 'switch research',
  ...)` through the same locked/journaled path as the operator command.
- Status verified active `research`, matching policy/blueprint metadata, no
  pending journal and released operator lock. Activated this lead through the
  documented `/manifold-activate` command in its verified Herdr pane `w9:p72`.
- `team.create` request `monotykamary-research-launch-01` created team
  `731349a6-94c2-4260-85df-a5b6cd51870f` (`repo-research`) and returned eight
  `launched` records. `peers` independently showed all eight research identities
  bound; engineering workers remained unbound.
- Herdr verified four research panes each in `w9:t2M` and `w9:t2N`. After dispatch,
  all eight showed `working`; `org.status` showed eight active assignments and no
  ready tasks. Connection/activity is not research acceptance.
- Canonical brief: [research-monotykamary.md](research-monotykamary.md). First-pass
  tasks use no write claims. `research-2` owns the inventory and distributes seven
  disjoint slices; `research-1` establishes the baseline and is the only future
  report author. Deep checks and synthesis remain later gated assignments.
- `git diff --check` passed after activation/brief updates. Report quality,
  completed research gates and simultaneous engineering/research remain unverified.
