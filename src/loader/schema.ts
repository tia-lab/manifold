import { ManifoldError } from '../errors.ts';
import { ProfileSchema } from '../types/profile.ts';
import type { Profile } from '../types/profile.ts';

export function validateProfile(input: unknown): Profile {
  try {
    return ProfileSchema.parse(input);
  } catch (error) {
    if (error instanceof ManifoldError) throw error;
    throw new ManifoldError('INVALID_REQUEST', 'Invalid compact profile.');
  }
}
