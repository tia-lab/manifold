import { z } from 'zod';
import type { ErrorCode } from './types/protocol.ts';

export class ManifoldError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ManifoldError';
    this.code = code;
  }
}
export class LaunchError extends Error {
  readonly uncertain: boolean;
  constructor(message: string, uncertain: boolean) {
    super(message);
    this.name = 'LaunchError';
    this.uncertain = uncertain;
  }
}
export function requireThat(condition: unknown, code: ErrorCode, message: string): asserts condition {
  if (!condition) throw new ManifoldError(code, message);
}
export function safeError(error: unknown): ManifoldError {
  if (error instanceof ManifoldError) return error;
  if (error instanceof z.ZodError) {
    const detail = error.issues.slice(0, 5).map(issue => {
      const path = issue.path.length ? issue.path.map(String).join('.') : '(root)';
      return path + ': ' + issue.message.slice(0, 120);
    }).join('; ');
    return new ManifoldError('INVALID_REQUEST', 'Invalid request: ' + detail);
  }
  if (error && typeof error === 'object' && 'errcode' in error &&
      [5, 6].includes(Number(error.errcode) & 255)) {
    return new ManifoldError('BUSY', 'SQLite busy; retry the same request ID after contention ends.');
  }
  return new ManifoldError('STORAGE_UNAVAILABLE', 'Storage operation failed; inspect durable receipts before retrying.');
}
