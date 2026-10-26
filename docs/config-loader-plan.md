# Manifold config loader: specification and implementation plan

Status: design only, rework after rev-1 review 51198541. Only this document
changes. No source or test file is edited. AGENTS.md and CLAUDE.md are untouched.
Authority: the human owner authorized this slice directly to lead. This document
implements the owner decisions and grants no source-write, git, broker, service or
activation authority. Evidence labels: source-inspected, proposed, untested. No
test or build is run for this design.

## 1. Decisions

1. A profile is one compact JSON file at SOURCE/manifold/PROFILE/profile.json with
   the whole setup: roles, agents, teams, permissions, launch profiles and
   connection references.
2. Legacy .pi/manifold/config.json plus teams.json remain readable when no pointer
   exists, preserving existing projects, sessions and history.
3. Sources are git: and url:. git uses host git, so SSH keys, ssh-agent and
   credential helpers work unchanged. url: is a public download. Manifold never
   reads, stores or logs a credential.
4. The pointer names a source and version. The lock pins the git commit where
   applicable and the SHA-256 of exact profile bytes. Only explicit commands fetch
   or change the lock.
5. USE is read-only use of fetched bytes. FORK is an editable working-repo copy
   with no upstream. The choice is per profile and changes only by command.
6. The pointer owns the project id. A profile never carries one. Switching keeps
   one SQLite database, one project id and continuous history.
7. Startup/import read only local pointer, lock, cache and journal; they never
   fetch. Missing or tampered material fails closed naming the exact command.
8. Every multi-file catalog mutation is journaled. One operator lock serializes
   mutations. A journal-aware recover works regardless of normal preconditions,
   including no DB.
9. Switching happens only at a reconciled boundary through the extended rebind.
   The current rebind refuses blueprint changes, so that is work package 1.
10. Per-agent definitions, workflows, metrics, scaling and Occam are out of scope.

## 2. Current contract, source-inspected

| Contract | Evidence | Loader consequence |
| --- | --- | --- |
| Manifest schema/defaults | src/types/policy.ts:17-31 | Profile expands to exactly this Manifest. |
| Id/env rules | src/types/policy.ts:3-4 | Reused for names and env references. |
| Manifest validation | src/policy.ts:43-68 | Run after expansion. |
| Legacy manifest/blueprint load, 128 KiB caps | src/policy.ts:70-78, src/teams-blueprint.ts:221-240 | Legacy mode keeps these paths. |
| safePath | src/policy.ts:25-42 | Traversal/symlink refusal only; it permits a directory at a file path and a missing target (:33-39). Add explicit regular-file checks. |
| Canonical digest | src/policy.ts:8-18 | Expanded digests unchanged. |
| Blueprint schema/validation | src/types/org.ts:118-128, src/teams-blueprint.ts:70-220 | Reused after expansion. |
| Launch secret/arg refusal | src/types/org.ts:60-86 | Compact profiles cannot bypass it. |
| Launch cwd inside root | src/herdr.ts:16-32 | Relative cwd expands inside root. |
| Store/Org guards | src/storage/store.ts:75-100, src/storage/org/core.ts:66-68 | Must use one loader result and detect policy/blueprint changes. |
| DB metadata project/root/policy | src/storage/database.ts:82-96 | Project id and root immutable. |
| Rebind identity/prior check | src/storage/database.ts:146-152 | digest({fromPolicy,toPolicy,reason}) omits blueprints; include both and compare in prior rows. |
| Rebind blueprint refusal | src/storage/database.ts:161-171 | Work package 1 removes only these two refusals. |
| Retained task kind resolution | src/storage/org/reads.ts:78, src/storage/org/assignments.ts:62,103, src/teams-blueprint.ts:253-265 | Removed kinds/templates would throw after a switch; add boundary checks. |
| Retire permission | src/storage/org/core.ts:81-82, src/storage/org/teams.ts:100-111 | Blueprint change could leave no role able to retire; add a boundary check. |
| Operator trust/error codes | src/extension.ts:166-185, src/types/protocol.ts:9-12 | Follow the same trust and error pattern; no new code. |
| Ignore rules | .gitignore:6-8 | state/ :6, experiments/ :7, sessions/ :8; add cache/journal rules in task 3. |

Workspace facts (source-inspected, no secrets printed): config.json 1529 bytes,
projectId manifold, five agents, teams true, teamIds [eng]; teams.json 3109 bytes;
.pi/manifold/state/ already holds the database.

## 3. Modes and ownership

Legacy mode: .pi/manifold/project.json absent. loadPolicy(root) plus
loadTeamsBlueprint(root, policy.teams); project id from Manifest.projectId; no
network, pointer, lock or cache. This is the compatibility/recovery path.

Profile mode: project.json present. It wins; legacy files are never merged. Project
id comes only from the pointer. The active profile is resolved from pointer,
lock/fork and cache, expanded, validated, and returned as one Manifest plus optional
TeamsBlueprint.

| Fact | Sole owner | Derived views |
| --- | --- | --- |
| Project id | pointer or legacy config | DB metadata, status |
| Source/version/active | pointer | lock keys, status |
| Exact fetched bytes | content-addressed cache plus lock checksum | expanded Manifest/Blueprint |
| Offline authority | pointer, lock, cache, journal | startup loader |
| Active policy | DB metadata.policy and metadata.blueprint | Store/Org guards |
| Editable fork | fork/NAME.json | expanded Manifest/Blueprint |
| Operation intent/rollback | journal.json | recover, status |
| Command serialization | operator.lock | mutating commands |
| Coordination history | existing SQLite database | reports, UI, NATS hints |

## 4. Files, caps and layouts

At the source: SOURCE/manifold/PROFILE/profile.json. PROFILE matches
[A-Za-z0-9_-]{1,64} (src/types/policy.ts:3). Self-contained: no include/extends/file
reference in format 1. One source may hold many profiles. Whitespace is part of the
checksum; Manifold writes compact, key-sorted JSON.

~~~text
.pi/manifold/
  project.json              tracked pointer; owns project id and catalog
  lock.json                 tracked pins for USE profiles
  config.json, teams.json   legacy; ignored when project.json exists
  fork/NAME.json            tracked editable FORK profile
  cache/profiles/SHA256.json  ignored content-addressed cache
  cache/tmp/                ignored partial downloads
  cache/git/URLSHA.git/     ignored bare git object cache
  journal.json              ignored transient operation journal
  operator.lock             ignored serialization lock
  state/, sessions/         existing ignored runtime state/transcripts
~~~

Caps: pointer 64 KiB; lock 128 KiB; profile/fork 128 KiB; journal 512 KiB; catalog
and lock 1..32. Journal max = 2*64 + 2*128 = 384 KiB of pointer/lock bodies plus up
to 128 KiB metadata/digests; fork bodies are not stored. Add ignore rules for
.pi/manifold/cache/, journal.json and operator.lock; state/ and sessions/ are
already ignored (.gitignore:6-8). Pointer/lock/fork are tracked and credential-free.

Pointer (project.json, strict): format 1; projectId uses Id and is the only project
identity; active is a name or null (null means activation fails closed until
use/switch); 1..32 profiles; use requires source/version; fork forbids them and uses
fork/NAME.json; unknown fields rejected; atomic write.

~~~json
{ "format": 1, "projectId": "manifold", "active": "eng", "profiles": {
  "eng": { "mode": "use", "source": { "kind": "git", "url": "git@github.com:org/profiles.git" }, "version": "v1.2.0" },
  "solo": { "mode": "use", "source": { "kind": "url", "url": "https://profiles.example.com" }, "version": "2026.10" },
  "local": { "mode": "fork" } } }
~~~

Lock (lock.json, strict): one entry per use profile, none for forks.

~~~json
{ "format": 1, "profiles": { "eng": {
  "source": { "kind": "git", "url": "git@github.com:org/profiles.git" },
  "version": "v1.2.0",
  "resolved": { "commit": "40-or-64-lowercase-hex", "sha256": "64-lowercase-hex", "bytes": 2345 },
  "fetchedAt": 1793022887835 } } }
~~~

sha256 covers exact profile bytes, not canonical JSON or expanded types; bytes
1..131072; commit required for git and null for url; source/version must match
pointer; mismatch, unknown extra entry, or lock entry for a fork is
CONFLICT/STORAGE_UNAVAILABLE; atomic write; only add/update/recover write it.

Cache: cache/profiles/SHA256.json content-addressed; cache/tmp/RANDOM.tmp removed on
failure; cache/git/SHA256(url).git bare, never checked out. Per-file cap 128 KiB.
Aggregate cache growth is not bounded until owner question 13 is approved; status
reports total bytes. Fork: fork/NAME.json, same compact format, copied byte-for-byte,
tracked editable, never overwritten (existing name CONFLICT). Created 0600 where the
OS supports it; Git records only the executable bit, so checkout mode is
umask-dependent. Mode is a warning, not a security boundary. Runtime cache/tmp is
0700; journal/operator.lock 0600.

Journal (journal.json, 512 KiB, ignored, 0600): written before any multi-file
catalog mutation and removed after commit. Covers add, update (active or inactive),
fork, use, switch and migrate. Stores operation, phase, reason, token, old/new
pointer and lock bodies, fork path/checksum (not bytes), and from/to digests:

~~~json
{ "format": 1, "operation": "use", "phase": "prepared",
  "reason": "profile use: eng v1.2.0", "token": "random-128-bit-hex",
  "from": { "pointer": null, "lock": null, "fork": null },
  "to": { "pointer": {}, "lock": {}, "fork": null },
  "rebind": { "needed": true, "fromPolicy": "64-hex-or-empty",
    "fromBlueprint": "64-hex-or-empty", "toPolicy": "64-hex",
    "toBlueprint": "64-hex-or-empty" } }
~~~

Operator lock (operator.lock, 0600, ignored): O_EXCL file with pid, token, command,
startedAt. Every mutating profile command and /manifold-rebind takes it for the
whole operation. Existing lock is BUSY/CONFLICT; recover may break it only when the
pid is dead. This prevents two add/switch/migrate processes from overwriting the
journal or restoring stale pointer bodies.

## 5. Compact profile schema, field by field

Strict format 1; leaf schemas reused. Only launch cwd changes shape: relative in the
profile, absolute after expansion.

| Field | Type/default | Expansion |
| --- | --- | --- |
| format | literal 1 | Selects this schema; not in Manifest. |
| humanFacingRole | Id | Manifest.humanFacingRole |
| roles | record Id -> { sendTo: [{role, scope}] }, nonempty, max 64 | Manifest.roles |
| teamIds | Id[], 1..64 | Manifest.teamIds |
| agents | AgentSchema[], 1..256 | Manifest.agents |
| maxActiveAttempts | int 1..256, default 8 | Manifest.maxActiveAttempts |
| connection | ConnectionSchema | Manifest.connection; env names only |
| blueprint | object, optional | TeamsBlueprint or undefined |
| blueprint.templates | record, required when blueprint present | TeamsBlueprint.templates |
| blueprint.taskKinds | record, default {} | TeamsBlueprint.taskKinds |
| blueprint.caps | Caps, existing defaults | TeamsBlueprint.caps |
| blueprint.permissions | record, default {} | TeamsBlueprint.permissions |
| blueprint.launchProfiles | record, optional | TeamsBlueprint.launchProfiles, cwd expanded |
| blueprint.deadlines | Deadlines, existing defaults | TeamsBlueprint.deadlines |

Forbidden: projectId, version, teams, unknown fields. PortableLaunchProfile is
LaunchProfileSchema with cwd changed to relative 1..4096, default ".", no absolute,
no ".."; resolved with safePath/realpath inside root and passed to
validateLaunchProfiles. Other launch fields and secret/identity refusals unchanged
(src/types/org.ts:60-86).

~~~json
{ "format": 1, "humanFacingRole": "lead",
  "roles": {
    "lead": { "sendTo": [{ "role": "architect", "scope": "same-team" }, { "role": "engineer", "scope": "same-team" }] },
    "architect": { "sendTo": [{ "role": "lead", "scope": "same-team" }] },
    "engineer": { "sendTo": [{ "role": "lead", "scope": "same-team" }] } },
  "teamIds": ["eng"],
  "agents": [
    { "id": "lead", "role": "lead", "team": "eng" },
    { "id": "arch-1", "role": "architect", "team": "eng", "parentId": "lead" },
    { "id": "eng-1", "role": "engineer", "team": "eng", "parentId": "lead" } ],
  "maxActiveAttempts": 6,
  "connection": { "serversEnv": "MANIFOLD_NATS_SERVERS", "auth": { "mode": "none" } },
  "blueprint": {
    "templates": { "eng": {
      "memberSlots": [{ "role": "lead" }, { "role": "architect" }, { "role": "engineer" }],
      "topology": { "mode": "hub", "convergerRole": "lead" },
      "bounds": { "minMembers": 3, "maxMembers": 3, "maxConcurrentAssignments": 3 },
      "acceptedTaskKinds": ["fix", "task", "design", "review"],
      "retirePolicy": { "mode": "owner" } } },
    "taskKinds": { "fix": { "template": "eng" }, "task": { "template": "eng" }, "design": { "template": "eng" }, "review": { "template": "eng" } },
    "caps": { "maxTeams": 4, "maxMembersPerTeam": 5, "maxActiveAssignments": 6, "maxClaimsPerAssignment": 4, "meshMaxRounds": 3 },
    "permissions": { "lead": { "mayAssign": true, "mayDispatch": true, "mayCreateTeam": ["eng"], "mayScaleTeam": true, "mayRetireTeam": true }, "architect": {}, "engineer": {} },
    "launchProfiles": { "engineer": { "kind": "pi", "executable": "/home/tia/.bun/bin/pi", "model": "deepseek/deepseek-flash", "cwd": ".", "arguments": ["--thinking", "high"], "newTab": false, "timeoutMs": 60000 } } } }
~~~

## 6. Exact expansion

~~~text
manifest = ManifestSchema.parse({ version: 1, projectId: PID,
  humanFacingRole: P.humanFacingRole, roles: P.roles, teams: false,
  teamIds: P.teamIds, agents: P.agents,
  maxActiveAttempts: P.maxActiveAttempts ?? 8, connection: P.connection })
validatePolicy(manifest)

if P.blueprint is absent: blueprint = undefined
else: blueprint = validateTeamsBlueprint({ version: 1,
  templates: P.blueprint.templates,
  ...(P.blueprint.taskKinds ? { taskKinds: P.blueprint.taskKinds } : {}),
  ...(P.blueprint.caps ? { caps: P.blueprint.caps } : {}),
  ...(P.blueprint.permissions ? { permissions: P.blueprint.permissions } : {}),
  ...(P.blueprint.launchProfiles ? { launchProfiles: expandCwd(P.blueprint.launchProfiles, root) } : {}),
  ...(P.blueprint.deadlines ? { deadlines: P.blueprint.deadlines } : {}) })
validateTeamsBlueprintPolicy(blueprint, manifest)
if blueprint: validateLaunchProfiles(root, blueprint)
~~~

expandCwd uses safePath(root, cwd) then realpath; missing, symlink, non-directory or
outside-root is INVALID_REQUEST/DENIED. The explicit validateLaunchProfiles call
closes the gap that validateTeamsBlueprint does not call it
(src/teams-blueprint.ts:200-208); only loadTeamsBlueprint does (:235). Tests cover
symlink, outside and missing cwd.

manifest.teams is false in profile mode because the blueprint is supplied as an
expanded object, not a second file; no derived copy is written. Expanded types are
exactly today's, so runtime operations, permissions, task kinds and launch
validation do not change. Digests are digest(manifest) and
teamsBlueprintDigest(blueprint) (src/policy.ts:8-18,
src/teams-blueprint.ts:242-244); a switch may change metadata.policy and
metadata.blueprint, never project id/root. Direct legacy-file consumers move to one
loader result: src/storage/store.ts:76-80, :92-94,
src/storage/org/core.ts:66-68, src/storage/database.ts:122-124.

## 7. Sources, versioning and fetching

Git: url is the repository URL; version is a ref or full commit id; path is
manifold/PROFILE/profile.json at that commit. URL: url is the source base; version
is a path segment; fetch is SOURCE/manifold/PROFILE/VERSION/profile.json. Open
question 1 records the versionless-base alternative.

Validate source values: reject userinfo with a colon, query, fragment, control
characters and credentials. git accepts https, ssh, git, file and scp-like
user@host:path. url accepts https; http only for loopback tests. No Authorization
header, cookie, credential file or credential env value is read or sent.

Git fetch uses execFileSync with an argument array, never a shell, with
GIT_TERMINAL_PROMPT=0 and a 30 s timeout. Resolve with git ls-remote (or accept a
full hex commit); ensure a bare cache cache/git/SHA256(url).git; fetch the exact
commit with depth 1. If the server rejects fetch-by-id: for a ref, fetch the ref
into a temporary ref and require rev-parse to equal the pinned commit (moved ref ->
TRANSPORT_DEGRADED); for a full commit, there is no ref, so shallow-fetch heads and
tags into cache refs, then require git cat-file -e COMMIT; if absent ->
TRANSPORT_DEGRADED naming update with a ref version. This fallback is time-bounded
and leaves the lock unchanged on failure. Read the blob with git cat-file after a
size check, SHA-256 exact bytes, then update the lock. Host git config, SSH keys,
ssh-agent and credential helpers are inherited. An interactive credential that
cannot be obtained non-interactively times out, with no hanging prompt.

URL fetch uses Node fetch with 30 s abort, manual redirects (max 3, same
https/loopback rule, no userinfo, no non-http), Content-Length and streaming caps
at 128 KiB, then parse/validate/checksum/atomic cache write. No ETag,
If-Modified-Since, cookie jar or authentication.

Version semantics: add and update are the only fetching commands; use, switch, fork
(cache copy), status, recover and startup never fetch. The lock pins a commit where
available and a checksum everywhere. A moved branch after locking has no effect on
startup; update is the only re-resolve. A switch never changes project id, database
path or history tables.

## 8. Command surface

One operator command, /manifold-profile, registered in the extension and requiring
ctx.isProjectTrusted() exactly as /manifold-rebind (src/extension.ts:166-185). It is
never a manifold tool op. It prints compact JSON with paths/digests, never profile
bodies or credentials.

| Command | Network | Writes | Boundary | Refuses |
| --- | --- | --- | --- | --- |
| add NAME SOURCE VERSION | yes | journal, cache, lock, pointer | no active change; refuses if runtime active | legacy mode (run migrate), duplicate different input, bad source/checksum |
| update NAME [VERSION] | yes | journal, cache, lock, pointer; rebind if active | only when active | fetch/boundary failure, fork entry |
| use NAME | no | journal, pointer active | yes, rebind if DB exists | active already set, missing cache/lock, boundary failure |
| switch NAME | no | journal, pointer active | yes, rebind if DB exists | no active profile, missing cache/lock, boundary failure |
| fork NAME | no | journal, fork file, pointer catalog | yes only if active | existing fork, boundary failure |
| status [NAME] | no | nothing | no | untrusted project, malformed files |
| migrate NAME | no | journal, fork file, pointer active | yes, rebind if DB exists | non-null active, existing fork, invalid legacy, boundary failure |
| recover | no | journal-driven convergence | no normal preconditions | malformed/foreign journal, live lock |

add: parse/fetch/verify/expand/validate. In legacy mode refuse INVALID_REQUEST and
say run migrate first; otherwise a pointer with active null would stop legacy
activation. With a pointer, write journal, cache, lock, catalog; active unchanged.
Identical repeat idempotent; different input CONFLICT. No activate/rebind. If a
runtime is active, refuse CONFLICT because the pointer change would force
STALE_POLICY; stop, add, then use/switch.

update: requires a use entry; fork refused. Fetch/validate first; no pointer/lock
change until validation succeeds. Inactive: journal, cache/lock/pointer version,
commit, no rebind. Active: full journal transaction and rebind; boundary refusal
restores old files. No floating ref or automatic update. If bytes/checksum are
identical, update the lock commit; changed false and no audit row.

use: requires active null; if set, refuse and name switch. Requires cache/lock;
never fetches; missing/tampered cache is STORAGE_UNAVAILABLE naming update. Expand,
compute digests, and if a DB exists require the zero-live-attempt boundary. Journal,
pointer active, rebind if DB exists, mark committed, delete journal. No DB: no
rebind; write pointer, mark committed; next activation creates metadata.

switch: requires active non-null; keeps one project id/DB/history. Requires target
cache/lock or fork; never fetches. Full journal transaction; boundary checks
authoritative. Byte-identical switch writes pointer, rebind changed false, no audit.

fork: copies verified cache bytes byte-for-byte to fork/NAME.json atomically;
refuses if it exists (new names only). Journal is written before the fork file.
Catalog becomes mode fork and lock entry is removed; upstream no longer applies. If
active, journal transaction rebinds (identical bytes -> changed false, no audit).
If inactive, no boundary/runtime change. Later edits raise STALE_POLICY until
operator switch.

status: read-only/offline; never fetches or writes. Reports mode; projectId/active;
per-profile source/version/mode/commit/checksum/bytes/cache path/checksum match;
expanded policy/blueprint digests; DB metadata digests/match; ignored legacy files;
journal phase and exact recover command; operator lock holder; boundary counts;
aggregate cache bytes; tracked-file mode warnings. A checksum match proves bytes
match the lock, not source trust.

migrate: requires no non-null active pointer. Reads/validates legacy files, exports
the compact profile (section 12), refuses existing fork/invalid legacy. Writes the
journal before the fork file, then fork, pointer catalog mode fork/active, rebinds
if DB exists, marks committed, deletes journal. On failure recover removes the new
fork and restores the old pointer. Keeps DB/project/root/rows; only metadata and one
immutable audit row change. Legacy files preserved byte-for-byte and ignored.

recover: operator-only, offline, no normal use/switch/migrate preconditions (active
may be any value; DB may be absent). Takes/breaks operator.lock per section 9, reads
journal.json, converges pointer/lock/fork and DB from journal bodies/phases, deletes
journal. It is the only correct recovery after a crash; retrying use/migrate is not
required and may be refused by preconditions.

## 9. Journal transaction, locking and recovery

Shared by add, update, fork, use, switch and migrate, including inactive catalog
mutations. Operator-only.

1. Acquire operator.lock O_EXCL (pid, token, command, startedAt); existing lock is
   BUSY/CONFLICT.
2. If journal.json exists, refuse CONFLICT and name recover; never overwrite.
3. Resolve/verify target into the content-addressed cache; expand/validate; compute
   current and target digests.
4. If a DB exists, read-only preflight requires metadata project/root match, live
   attempts 0, active assignments 0, unreleased claims 0, pending/uncertain launches
   0, waiting expectations 0. Not authoritative; rebindPolicyTo re-checks in BEGIN
   IMMEDIATE.
5. Write journal.json phase prepared, token, old/new pointer and lock bodies, fork
   path/checksum (bytes from cache), rebind from/to digests. O_EXCL.
6. Apply files: fork (if any), pointer, lock.
7. If a DB exists and target differs, call rebindPolicyTo(root, target, reason). It
   updates metadata.policy and metadata.blueprint together, inserts one audit row
   only when changed, and commits.
8. Update phase committed atomically; delete journal; release lock.

On step 6/7 error, restore old files from the journal (or delete a newly created
fork), delete the journal if restore succeeds, release lock, rethrow. If restore
fails, leave journal/lock for recover; do not guess.

recover:

1. Acquire operator.lock; break only when its pid is dead, else BUSY/CONFLICT. Read
   journal.json; malformed/unknown is STORAGE_UNAVAILABLE. Missing journal is no-op.
2. If rebind and a DB exists, read metadata.policy/blueprint: DB == to ->
   forward-commit new files, mark committed, delete journal; DB == from -> roll back
   old pointer/lock, remove new fork, delete journal; neither -> STORAGE_UNAVAILABLE.
3. If no DB or no rebind: phase committed -> ensure new files (fork bytes from
   cache), delete journal; phase prepared -> roll back old files, remove new fork,
   delete journal.
4. Release lock; report forward/rollback/no-op.

| Crash point | DB | Files | Recovery |
| --- | --- | --- | --- |
| before journal | old | old | no journal; retry |
| after journal, before files | old | old | prepared -> rollback, delete journal |
| after fork, before pointer | old | partial | prepared -> rollback, remove fork |
| after pointer, before lock | old | pointer new/lock old | prepared -> restore old |
| after lock, before rebind | old | new | prepared -> rollback old files |
| after rebind, before committed | new | new | DB == to -> forward, delete journal |
| after committed, before delete | new | new | forward, delete journal |
| after delete | new | new | no-op |

This works for add/update-inactive/fork-inactive (no rebind: phase decides), for
use/migrate (DB == to wins even if phase is prepared), and no-DB projects (phase
decides). It does not depend on use requiring active null or migrate requiring no
active pointer. Max-size test: 384 KiB bodies plus metadata fit under 512 KiB; one
byte over is INVALID_REQUEST.

**Rebind contract (work package 1).** rebindPolicyTo computes
requestId = 'rebind-' + digest({fromPolicy,toPolicy,fromBlueprint,toBlueprint,reason}).slice(0,24)
and a prior row must match root, all four digests and reason. changed is true when
either policy or blueprint differs. A no-op writes no metadata and no audit row; an
existing row with the same request identity returns replay true without a second row.
Only two refusals are removed: the fromBlueprint === toBlueprint checks at
src/storage/database.ts:162-163 and :170-171. Kept: project/root immutability, live
attempts, active assignments, unreleased claims, pending/uncertain launches, waiting
expectations, active team member role, team template existence, proposed-intent
member role, retained pending/ready dispatcher/assigner, and unprocessed mail.
Added: retained task kind exists in target taskKinds and is accepted by its template;
every non-retired team retains a mayRetireTeam role, and owner-mode templates retain
a human-facing mayRetireTeam agent; active member and proposed-intent launch profiles
exist in target launchProfiles. The metadata update uses
WHERE singleton=1 AND policy=? AND blueprint=?.

## 10. Trust and safety

- Every pointer/lock/cache/fork/journal/lock path uses safePath (src/policy.ts:25-42).
  safePath permits a directory at a file path and a missing target (:33-39), so the
  loader adds readRegularFile: safePath, lstat, require isFile and non-symlink,
  enforce size before reading. Missing pointer means legacy; missing expected
  lock/cache/fork is STORAGE_UNAVAILABLE; directory/FIFO/socket/device is DENIED.
- Profile names use Id; version/source segments are validated; cache paths derive
  only from SHA-256, never user text.
- No archive extraction, include, extends or symlink materialization in format 1. A
  future format referencing files must apply the same checks before reading.
- Limits: profile/fork 128 KiB, pointer 64 KiB, lock 128 KiB, journal 512 KiB,
  catalog/lock 32, source body stream-aborted at 128 KiB. Aggregate cache growth is
  unbounded until owner question 13; status reports bytes.
- Checksums SHA-256 exact bytes. Mismatch is STORAGE_UNAVAILABLE, refuses
  activation, names add/update; never silently refetch.
- No credentials: reject userinfo/query/fragment/token-like source values; no
  Authorization/cookie on url; launch secrets already rejected
  (src/types/org.ts:60-86); pointer/lock/cache/fork have no credential fields;
  Manifold never reads credential files or credential env values.
- No network at startup/import; loader does not import source fetch modules. A test
  poisons fetch/git and asserts cache-only activation succeeds.
- Partial fetch: O_EXCL temp, fsync, verify size/checksum/parse, rename into
  content-addressed path; failure unlinks temp and leaves pointer/lock unchanged.
- Offline: status/activation/recover use local material; missing cache fails closed
  with exact command. add/update fail TRANSPORT_DEGRADED and change no active state.
- Modes: runtime cache/tmp 0700; journal/operator.lock 0600. Tracked files created
  0600 where possible, but Git does not preserve that mode; read-time mode warning,
  not a security boundary.
- Cross-process: operator.lock O_EXCL plus O_EXCL journal. Concurrent commands fail
  BUSY/CONFLICT rather than overwrite a journal or restore stale bodies. Stale locks
  broken only when the recorded pid is dead.
- No-op rebind/switch/fork: changed false means no policy_rebinds row; replay of an
  existing row returns replay true without a second row.

## 11. Failure cases and error codes

| Condition | Code | Behaviour |
| --- | --- | --- |
| Untrusted project, operator command | DENIED | Refuse before reading/writing. |
| Symlink, traversal, directory/FIFO/socket at a file path | DENIED | Refuse; do not follow. |
| Malformed JSON, unknown field, bad id/version/source, oversize, profile projectId | INVALID_REQUEST | Refuse; no partial state. |
| Expansion fails Manifest/Blueprint validation | INVALID_REQUEST | Refuse with detail. |
| use with active set; switch with active null; add in legacy | INVALID_REQUEST | Refuse and name the correct command. |
| Duplicate add with different input, existing fork, journal present, live lock | CONFLICT | Refuse; preserve files. |
| Active assignments, unreleased claims, pending/uncertain launches, waiting expectations | CONFLICT | Refuse before mutation or roll back. |
| Live attempts at rebind | STALE_ATTEMPT | Stop/release sessions first. |
| DB project/root mismatch | STORAGE_UNAVAILABLE | Profile cannot change identity/root. |
| Missing cache, checksum mismatch, missing lock entry, unresolved journal, unknown DB | STORAGE_UNAVAILABLE | Fail closed; name status/add/update/recover. |
| Network/DNS/TLS/HTTP/git failure, ref moved during fetch | TRANSPORT_DEGRADED | Fetch failed; no active state changed. |
| SQLite busy | BUSY | Existing safeError mapping. |
| Concurrent policy change during rebind | STALE_POLICY | Optimistic update matched 0 rows; roll back files. |
| Runtime sees edited fork/profile | STALE_POLICY | Guards refuse until operator switch. |
| Cap/size limit | LIMIT or INVALID_REQUEST | Existing cap behaviour; loader limits are INVALID_REQUEST. |

Codes at src/types/protocol.ts:9-12; no new code. Messages name the exact command
and never print a credential or profile body.

## 12. Migration of this repository

Current source-inspected state: legacy config.json/teams.json, projectId manifold,
teams true, DB already under .pi/manifold/state/. Must not lose team, assignments,
messages, claims, tasks or transcripts.

1. Require no non-null active pointer and no live runtime. Run in an unbound Pi
   session (no --manifold-agent) so the command owns no live attempt. If a pointer
   with active null exists use its projectId; otherwise read it from the validated
   legacy Manifest.
2. Load legacy policy/blueprint with loadPolicy/loadTeamsBlueprint; do not treat the
   DB as configuration.
3. Export compact format 1: copy humanFacingRole, roles, teamIds, agents,
   maxActiveAttempts and connection; copy blueprint without version; convert each
   launchProfiles.cwd from absolute to a path relative to root (for this repo cwd
   equals root, so "."); remove projectId, Manifest.teams and legacy version.
4. Validate the export through the same schema/expansion; require the expanded
   blueprint to be semantically equal to the legacy blueprint by canonical digest.
5. Write compact bytes to the content-addressed cache first, then journal.json phase
   prepared with old/new pointer, fork path/checksum and rebind digests. Only then
   create fork/NAME.json (suggested NAME local); refuse if it exists.
6. Apply pointer active, rebind if DB exists, mark committed, delete journal.
7. On failure recover removes the new fork, restores the old pointer (or removes the
   new one), leaving legacy active. Legacy files are preserved byte-for-byte and
   then ignored.
8. No-DB branch: journal rebind.needed false; write fork/pointer, mark committed,
   delete journal. Next activation creates metadata. No history to prove; test it.

History proof: same DB path/root; same metadata.projectId; unchanged row counts for
teams, team_members, tasks, assignments, claims, messages, operations,
assignment_phases and policy_rebinds except one new immutable row. metadata.policy
changes because Manifest.teams false; record exact from/to digests. No transcript,
session directory or state file deleted/moved.

## 13. Work breakdown

Disjoint write paths; task 2 defines shared interfaces so 3-5 can run in parallel.

| # | Task | Depends | Write paths | Acceptance |
| --- | --- | --- | --- | --- |
| 1 | Rebind target/identity/checks | none | src/storage/database.ts, src/types/storage.ts, tests/policy-rebind.test.ts, tests/rebind-blueprint.test.ts | Add rebindPolicyTo; keep rebindPolicy(root,input) as legacy wrapper; requestId/prior equality include both blueprints; changed includes blueprint; no-op no audit; remove only the two blueprint-equality refusals; keep all other refusals; add retained task-kind/template acceptance, mayRetireTeam/owner retire viability, member/intent launch-profile checks; audit immutable; legacy /manifold-rebind works without extension.ts edit. |
| 2 | Compact schema/expansion | none | src/types/profile.ts, src/loader/schema.ts, src/loader/expand.ts, tests/profile-schema.test.ts | Strict format 1; forbidden fields rejected; exact field map; relative cwd; explicit validateLaunchProfiles; expanded types pass existing validators; digest stability; adversarial cases. |
| 3 | Paths/cache/atomic/ignore | 2 | src/loader/paths.ts, src/loader/cache.ts, .gitignore, tests/profile-cache.test.ts | readRegularFile (isFile/no symlink/size); directory/FIFO/socket/missing tests; atomic write; checksum/partial refusal; add ignore rules for cache/journal/operator.lock; correct .gitignore:6-8. |
| 4 | Git source | 3 | src/loader/source-git.ts, tests/profile-source-git.test.ts, tests/fixtures/profiles/git/** | ls-remote; fetch-by-commit; ref fallback; full-commit shallow heads/tags + cat-file -e; pin commit; blob size/checksum; no shell; credential URL refusal; moved branch; missing object; offline. |
| 5 | URL source | 3 | src/loader/source-url.ts, tests/profile-source-url.test.ts | Version path; redirects/timeout/size; https/loopback; no auth/cookies; 404/5xx/partial; traversal; checksum. |
| 6 | Startup loader/guards | 1,3 | src/loader/load.ts, src/loader/index.ts, src/storage/store.ts, src/storage/org/core.ts, tests/profile-load.test.ts, tests/profile-guard.test.ts | Legacy unchanged; profile offline; pointer wins; projectId injected; journal present fails closed naming recover; guards detect edited fork/profile; no startup fetch. |
| 7 | Migration export | 2,6 | src/loader/migrate.ts, tests/profile-migrate.test.ts | Exact legacy export; semantic equality; history proof; legacy preserved; no-DB branch; journal-before-fork; rollback; idempotence. |
| 8 | Commands/journal/lock/recover | 1,4,5,6,7 | src/loader/commands.ts, src/extension.ts, tests/profile-commands.test.ts, tests/profile-journal.test.ts | All command semantics; legacy add refusal; operator lock; O_EXCL journal; crash matrix; no-op audit; concurrent/stale lock; exact errors; /manifold-rebind caller uses loader target. |
| 9 | Docs/acceptance | 8 | docs/config-loader-plan.md, specs/structure.md, specs/acceptance.md, docs/architecture.md, README.md, skills/manifold/SKILL.md | Docs match code; acceptance entries with commands/counts; owner examples; no AGENTS/CLAUDE edit. |

Non-overlap: task 1 owns database.ts/types/storage.ts; task 6 store.ts/org/core.ts;
task 8 extension.ts/commands. Task 2 owns types/profile.ts; 3-5 import without
editing. Task 6 owns loader/index.ts; 4,5,7,8 import direct modules. Task 3 owns
.gitignore. Task 4/5 fixtures are separate; tests use temp dirs, never the real DB.
Task 9 is a follow-up; this assignment writes only docs/config-loader-plan.md.

## 14. Required tests, including adversarial cases

Every task runs npm run check plus targeted node --test files. Task 8/final runs the
full npm test and reports actual counts; do not copy a previous count.

Rebinding: blueprint-only, policy-only and both-change at a safe boundary update
both columns and write one audit row; requestId/prior include both blueprints;
blueprint-only replay is not mistaken for a different change; no-op has no audit;
project/root change -> STORAGE_UNAVAILABLE; live attempt -> STALE_ATTEMPT; active
assignment/claim/launch/expectation -> CONFLICT; removed active member/template/
member launch profile -> CONFLICT; removed proposed-intent member/role/profile ->
CONFLICT; retained pending/ready task with removed kind or non-accepting template ->
CONFLICT; non-retired team with no mayRetireTeam role, or owner-mode team with no
human-facing mayRetireTeam agent -> CONFLICT; unprocessed mail for removed agent ->
CONFLICT; policy_rebinds UPDATE/DELETE triggers abort; no external call inside.

Schema/expansion: table-driven fields; omitted blueprint -> teams false/undefined;
present -> exact defaults/version 1; projectId/version/teams/unknown rejected;
duplicate ids/reserved control/unresolved role/team/parent/cycle rejected; cwd
"."/subdir accepted; absolute/../symlink/outside/missing refused; explicit
validateLaunchProfiles covers symlink/outside/missing; launch secret/identity
refusals preserved; digest stable; 128 KiB accepted, one over refused.

Files/cache: readRegularFile rejects directory/FIFO/socket/symlink/missing;
optional missing pointer is legacy; checksum/truncated/empty/oversized refused;
atomic write leaves no partial; traversal in name/version/source refused; cache path
hex only; runtime modes 0600/0700; tracked mode warning; .gitignore correct.

Git: local tag pins commit/checksum; second activation no git call; branch moved
after lock leaves startup pinned and requires update; missing object ->
STORAGE_UNAVAILABLE naming update; by-id rejection -> ref fallback verifies same
commit, moved ref -> TRANSPORT_DEGRADED; full-commit by-id rejection -> shallow
heads/tags + cat-file -e, absent -> TRANSPORT_DEGRADED; userinfo/token URL refused
and absent from lock/errors/logs; timeout/non-zero git -> TRANSPORT_DEGRADED with no
state change; ".." in profile name refused before git.

URL: local server serves versioned path and exact bytes cached/locked; 404/500/
timeout/truncated/lying length/>128 KiB refused with no state change; redirect chain
within limit succeeds; userinfo/non-http/over-limit redirect refused; no
Authorization/Cookie/token header (server-side assert); traversal refused; https
enforced, loopback http allowed.

Startup/guards: legacy unchanged; profile use activates from pointer/lock/cache with
poisoned fetch/git and no network; missing cache/lock/checksum/pointer-lock
disagreement fails closed with exact command; pointer wins over legacy; profile
projectId injected and profile-borne projectId rejected; journal present ->
STORAGE_UNAVAILABLE naming recover; Store guard detects fork/cache edit; Org guard
detects blueprint-only change; no fetch/git at import/startup.

Commands/journal: add in legacy refuses; add with pointer catalogues/caches without
active change; identical repeat idempotent; different input CONFLICT; active runtime
refused. update inactive commits lock/pointer only; active boundary refusal restores;
active success rebinds. use active-null succeeds, active-set refuses; switch
active-null refuses, success keeps rows/project id. use/switch/status/recover no
network. fork refuses overwrite, journals before fork, removes upstream/lock, active
identical changed false/no audit, inactive no boundary. migrate preserves legacy,
exports semantically, rebinds or no-DB, proves history, rolls back, refuses second
run. recover works at every crash row for use/migrate/add/update-inactive/
fork-inactive, including no-DB and regardless of active/pointer preconditions.
status mutation-free, reports journal/lock/cache bytes/mode warnings. Concurrent
commands: second fails BUSY/CONFLICT; no journal overwrite; stale lock broken only
when pid dead. Max-size journal (384 KiB bodies + metadata) succeeds; >512 KiB
refused. No-op switch/fork writes no audit. Every command untrusted -> DENIED before
writes; peer tool op cannot invoke profile commands.

## 15. Rejected alternatives

Two files plus include (not self-contained, split checksums); fetch at startup/import
(offline/trust); tokens in pointer/URL/profile (security boundary); git
clone/checkout for USE (tree writes, symlink risks, blurs USE/FORK); git archive
--remote (inconsistent support, still needs auth); projectId in profile (prevents
sharing, second identity owner); relative cwd against source cache (cache is not the
project); materialized blueprint cache file (second authoritative copy); auto-
migrate on first activation (implicit policy change); profile switching as a tool op
(peer data, operator boundary); full upstream clone for fork (not a second VCS
checkout); lock only a branch/tag (refs move); floating version at startup (offline/
pinned); loose schemas for forward compatibility (silent typos); Manifest.teams as a
path to profile JSON (not a TeamsBlueprint file); path-only journal (recovery depends
on new files); raising the journal cap without serialization (concurrent overwrite);
recovery by retrying the original command (ambiguous preconditions; recover reads
the journal).

## 16. Open questions for the owner

1. URL version layout: SOURCE/manifold/PROFILE/VERSION/profile.json here, versus a
   versioned base URL with version only as a label.
2. Host-specific launch fields (executable, pane, tab): shared profile or per-host
   overlay/environment substitution later?
3. Legacy lifetime: keep legacy files readable indefinitely or deprecate?
4. Fork overwrite: refuse all existing forks here; is an explicit replace wanted?
5. add activation: add never activates; add a first-profile activation flag?
6. Catalog bounds: 32 profiles/lock entries versus the existing 64-entry caps.
7. Checksum scope: raw bytes plus expanded digests in DB, or also in lock?
8. Local/file sources: allowed for tests/offline mirrors; restrict production?
9. Proposed-intent launch profiles: work package 1 adds the check; confirm scope.
10. Multiple profiles per source commit: per-profile or commit-level lock entry?
11. URL redirects: allow up to 3 same-scheme or refuse all?
12. status in an untrusted project: require trust or allow redacted read-only?

13. OWNER OPEN QUESTION (review finding 10) - fork lifetime/unfork/remove.
    Fork is one-way. Recommendation: add unfork NAME to convert a fork back to USE
    (verify cache, require boundary if active, archive the fork file rather than
    delete it) and remove NAME for inactive profiles only (remove catalog/lock
    references, archive fork file, refuse active or last profile). This preserves
    history and lets the catalog shrink. Owner must choose whether unfork is allowed
    and what happens to local fork bytes.

14. OWNER OPEN QUESTION (review finding 13) - cache bound.
    Recommendation: add explicit gc (keep blobs referenced by the current lock,
    remove unreferenced blobs, git gc --prune=now for the bare cache), a soft
    aggregate cap such as 64 MiB at which add/update refuse LIMIT and name gc, and
    status reporting of total bytes. No automatic deletion of referenced bytes.
    Owner must choose the cap and whether unreferenced blobs are deleted
    automatically or only by gc.

## 17. Evidence and limitations

Source-inspected, no source edit: src/policy.ts, src/types/policy.ts,
src/teams-blueprint.ts, src/types/org.ts, src/storage/database.ts,
src/storage/store.ts, src/storage/org/core.ts, src/storage/org/reads.ts,
src/storage/org/assignments.ts, src/storage/org/teams.ts, src/extension.ts,
src/herdr.ts, src/types/protocol.ts, src/types/storage.ts, src/errors.ts,
.gitignore, docs/architecture.md. .pi/manifold/config.json and teams.json shapes
were read without printing credential values; auth was treated as redacted.

Not verified by execution: no test, build, git, database or network command was run
for this design; only this document is edited. Migration history proof, crash matrix
and network behaviour are proposed/untested. Line numbers may move. This is not
proof of implementation, owner acceptance or credential security.
