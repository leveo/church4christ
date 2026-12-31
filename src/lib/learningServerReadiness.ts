// Whether the server administrator has finished the settings the Learning providers need.
// Only presence is reported; values never leave the Worker.
import type { LearningProviderKind } from './learningModel';

const SHARED = ['APP_ORIGIN', 'LEARNING_CREDENTIAL_KEYS'] as const;
const PROVIDER: Record<LearningProviderKind, readonly string[]> = {
  google_classroom: ['GOOGLE_CLASSROOM_CLIENT_ID', 'GOOGLE_CLASSROOM_CLIENT_SECRET'],
  canvas: ['CANVAS_OAUTH_CLIENT_ID', 'CANVAS_OAUTH_CLIENT_SECRET', 'CANVAS_ALLOWED_ORIGINS'],
};

/** Before a connection exists either provider will do; afterwards every provider in use must be set. */
export function learningServerReady(
  environment: Readonly<Record<string, unknown>>,
  providersInUse: readonly LearningProviderKind[],
): boolean {
  const present = (name: string) => typeof environment[name] === 'string' && environment[name] !== '';
  const ready = (provider: LearningProviderKind) => PROVIDER[provider].every(present);
  return SHARED.every(present) && (providersInUse.length === 0
    ? ready('google_classroom') || ready('canvas')
    : providersInUse.every(ready));
}
