# Engineering contract

- Owner requirement: TypeScript, clean semantic modules, **at most 700 lines per
  maintained file**, including small dependency metadata. No arbitrary numbered
  splits, compressed code to game the limit, empty scaffolding or speculative layers.
- Zod schemas and shared inferred types belong in semantic `src/types/` modules.
  Infer with `z.infer`; derive Pi JSON Schema, do not maintain duplicate models.
  The provider-facing schema has an object root derived from the Zod variant fields;
  authoritative Zod parsing still rejects cross-operation fields/missing arguments.
- Separate policy, storage, transport and Pi lifecycle. Types import no runtime
  implementation. Use standard facilities before adding dependencies.
- Pin dependencies. npm/git Pi installation installs runtime dependencies. Pi,
  its native TUI and typebox are host peers; local-path development installs dependencies explicitly.
- Node 24.x >=24.9; built-in SQLite, still experimental in the inspected runtime.
  No Bun/Rust support or silently substituted driver.
- Validate trust boundaries before effects; preserve durable acceptance, retry
  safety, retained history, safe errors and security rather than shortening them.
- Performance is acceptance: indexed bounded inbox/outbox queries, bounded bodies/
  pages/queues, cached statements, single-flight transport. Send never awaits NATS,
  recipient or model. Benchmark critical paths and retain actual observations.
- Strict TypeScript and native node:test/assert. Builds alone are not acceptance.
  Label live NATS/Pi/model checks pending until actually exercised.

See [structure.md](structure.md), [communication.md](communication.md) and
[acceptance.md](acceptance.md).
