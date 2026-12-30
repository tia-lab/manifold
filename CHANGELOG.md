# Changelog

All notable changes to this project are documented here.

## [0.1.3] - 2026-12-30

### Fixes

- storage: stop opening a project from waiting behind a concurrent writer
- build: sync the npm lockfile and drop the machine-specific commit hook path

### Other

- make the suite independent of the owner machine
- test every push and publish releases only after a green run
- stop tracking internal agent and design docs
## [0.1.2] - 2026-11-09

### Features

- rooms: add deterministic bounded room.digest
- rooms: project room reads to omit bodies on request
- rooms: add durable read cursor and per-room unread counts
- attention: surface priority mail first in the inbox notice
- send: add permissioned, rationed, audited priority mail
- comprehensive tests for policy rebind scenarios in Pillar 2
- claims: scope path claims and launches to workspace roots
- policy: add opt-in multi-root workspace foundation

### Fixes

- skill: update description and clarify configuration details in onboarding guide

### Other

- Merge pull request #4 from tia-lab:runtime
- live: add live tests for the gate, elasticity, priority and rooms
## [0.1.1] - 2026-10-29

### Features

- policy: fence idle sessions by policy generation

### Fixes

- attention: retry idle notices after backoff
- launch: detach Herdr launch and recover stranded attempts
- apply hub assignment guard to effective phase topology
- reject hub assignments that could never be finalized

### Other

- Merge pull request #3 from tia-lab:fix
## [0.1.0] - 2026-10-29

### Features

- show paused notification delivery with yellow half dot
- add interactive profile submenu to the TUI
- make system map filterable and scrollable

### Other

- Merge pull request #2 from tia-lab:tui
## [0.0.2] - 2026-10-28

### Other

- No recorded changes.
## [0.0.1] - 2026-10-28

### Features

- add one-screen system map to the Manifold TUI
- add human Messages/Rooms screen to the Manifold TUI
- add team room policy, lifecycle and reader grants
- integrate room deliveries with inbox and attention
- add durable team room core (schema v4)
- add redacted observer project assignment view
- add the Manifold overlay TUI shell
- enable issue reporting into gitignored .dev/issues
- optional file-backed agent issue reporting with templates, dedupe and skill
- agent ergonomics - help, now, diagnose, org.list, close, object evidence, projection, triage notices
- one human command /manifold with a TUI home for every action
- ship both skills and write a project README on init
- scaffold a minimal project explicitly and document every operation
- bound stored messages with a configurable retention cap
- report legacy config files and add the read-only manifold doctor
- make permission and digest refusals name the governing field and recovery
- add team.archive and actionable name-conflict messages
- add whoami self-describe read with permissions, mine filters and capacity
- refuse assignment to agents with no live or pending session
- require a connected broker at activation and refuse without one
- enforce one owner channel, declare the full pool and adopt expired releases
- migrate the live database to v3 and activate pm-managed
- allow the v3 upgrade across a policy change at the release boundary
- let the intent creator reconcile and validate stored topology at rebind
- release a scaled-down member pane and attempt in two transactions
- project attempts before compose so in-flight seats cannot over-commit
- remove team.create, propose and propose-change; compose is the only creation path
- compose authority comes from permission, not the converger role name
- allocate a free seat before sharing an agent across teams
- add team.compose with pool allocation and per-owner quota
- replace team permission booleans with compose/scale/retireOwn
- move attempt ceilings into project limits with rebind support
- add additive schema v3 with mandatory team creator
- comprehensive tests for profile composition functionality
- add research profile and associated documentation, including acceptance criteria and task definitions refactor: update .gitignore and project configuration for new team management chore: implement tests for research profile validation and team interactions
- comprehensive tests for profile source URL fetching and rebind blueprint functionality
- comprehensive tests for phase reads, policy rebinds, rework cycles, and termination idempotency
- add teams blueprint and validation tests
- enhance team management and assignment handling
- update provider-schema regression details and live DeepSeek acceptance results
- termination and watchdog tests for team management and assignment handling
- comprehensive tests for migration, blueprint validation, team lifecycle, and topology handling
- enhance communication and inspector features
- Enhance storage and transport layers with improved error handling and performance metrics
- introduce manifold tool for durable project communication

### Fixes

- reject profile collisions and diagnose assignment ownership blocks
- correct room pagination cursors and idempotent access requests
- close run-3 room, task and validation reports
- add room access requests and close run-2 guidance gaps
- expose room access, assignment capacity and phase errors
- close room grant, task owner and claim diagnostics issues
- wake unread idle agents and add filtered live Messages feed
- clarify room grants and support dependency pre-assignment
- close full-power findings for scale, help, peers and now
- make the overlay opaque and boxed
- record a member that released itself during the close and clear dead intents
- validate team creators on rebind and make the column-race proof deterministic
- clear the planned attempt on a failed close and make schema adds race-safe
- make the release plan durable, correct the launch preflight and classify busy codes
- close duplicate panes, preflight team launches and refuse inert nested phases
- release seats after binding, preflight scale launches and guard phase convergers
- converge topology authority, seat projection and release liveness per review 4
- close the activation write, release-window and audit holes found in review 3
- close the second review findings (slot profiles, owner-mode, rebind role, release ordering)
- address the independent review findings in compose, release and rebind
- trim compose slot demand to the requested size

### Other

- support explicit initial release version
- Merge pull request #1 from tia-lab:teams
- add opt-in bun release workflow
- record run-4 pass and seven new reports
- record run-3 full-power pass and new reports
- record post-fix live pass and new friction reports
- record post-fix full-power verification
- pass full-power rerun with attempt-aware review oracle
- describe Manifold as local-first, not small
- bring README up to date with rooms, TUI and current ops
- verify design/review rooms at maximum full-power load
- clarify multiple room memberships and reader cap
- specify first-class team rooms
- add and pass the full-power live integration test
- drop archived filename citations from current tests and contract
- rename project.json to config.json and remove legacy detection
- single guidance source, present in every project .pi/manifold
- make the project README self-contained for agents without package access
- add a validated team example and point the docs and skill at it
- add a role-agnostic elasticity playbook to the organizer skill
- make both skills role-agnostic (capabilities and blueprint data)
- make the manifold skill tool-first and install it into live roots
- live elastic workflow suite (09-12) with observers and a real worker kill
- live hub converger authority (11) passes
- live quota and ceiling passes; log L5 and label live vs scripted
- add the hub converger authority test and honest release wording
- add the quota and attempt-ceiling live test
- add the elastic workflow test and record the release race it found (L4)
- detect the rendered ACK in the runner
- one-at-a-time live runner, durable 02 criteria, all eight pass
- complete the live matrix (all eight pass) and record the run findings
- run T2 with one operator prompt and prove cross-process visibility from the worker session
- require an interactive pane before the first prompt
- apply the harness review exactness items
- keep live roots on a local filesystem and fix the handle check
- stop opening the live DB under running panes and verify from durable rows
- land the first live tests, their evidence and the run issues document
- state that claims are advisory, not a write lock
- finish removing stale plan claims and narrow the citation contract
- split the review trail under the 700-line cap (green gate after [53])
- align plan and contract with the implemented behaviour
- make plan citations symbol-level and prove them with tests
- convert the last org and launch creation sites to compose
- compose the remaining org suites
- compose the launch, provision and creation suites
- compose lifecycle and termination-idempotency suites
- compose topology, ownership and dedupe suites
- compose rework suite through the pool allocator
- compose org suites through the pool allocator
- remove legacy configuration, profiles and op name
- add bounded team elasticity contract and implementation plan
- record PM close-out evidence for the launch-layout change
- align termination fixture with policy-driven human-facing layout
- tests to use new team management methods and update project configuration
- teams blueprint integration across tests and examples
- remove old commitlint configuration and add new one
- contracts
- Initial commit
