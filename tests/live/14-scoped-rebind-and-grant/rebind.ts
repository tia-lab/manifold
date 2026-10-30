import { join } from 'node:path';
import { loadActiveConfiguration } from '../../../src/loader/index.ts';
import { rebindPolicyTo } from '../../../src/storage/database.ts';

// OPERATOR STEP (documented in README.md): add exactly one agent to the live config.json first,
// then run this file. It performs the same rebind the CLI performs; the additive change must
// fence only the added agent and leave every live session authoritative.
const here = import.meta.dirname, root = join(here, 'root');
const result = rebindPolicyTo(root, loadActiveConfiguration(root), 'live 14: one agent added');
console.log(JSON.stringify(result));
