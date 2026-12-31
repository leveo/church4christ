// Picks the right provider for a mapped course and reads its live roster with the
// connection's stored authorization. Runtime Worker secrets are passed in by the caller.
import type { AppDb } from './appDb';
import { getCanvasRosterAccess } from './learningCanvasAdmin';
import { readCanvasAllowedOrigins } from './learningCanvasOrigins';
import { importLearningCredentialKeyRing } from './learningCredentials';
import { getGoogleClassroomRosterAccess } from './learningGoogleAdmin';
import {
  readCanvasParticipant,
  readCanvasRoster,
  readGoogleClassroomParticipant,
  readGoogleClassroomRoster,
  type LearningRoster,
  type LearningRosterParticipant,
} from './learningRoster';
import type { LearningStaffCourse } from './learningStaffDb';
import type { LearningSynchronizationEnv } from './learningSyncOrchestration';

export class LearningRosterUnavailableError extends Error {
  readonly code = 'learning_roster_unavailable' as const;
  constructor() {
    super('learning_roster_unavailable');
    this.name = 'LearningRosterUnavailableError';
  }
}

export interface LearningRosterReader {
  /** Whether this connection was granted the optional Google email permission. */
  readonly emailAccess: boolean;
  list(): Promise<LearningRoster>;
  find(externalUserId: string): Promise<LearningRosterParticipant | null>;
}

const configured = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

export async function openLearningRoster(
  db: AppDb,
  environment: LearningSynchronizationEnv,
  course: LearningStaffCourse,
): Promise<LearningRosterReader> {
  try {
    if (!configured(environment.LEARNING_CREDENTIAL_KEYS)) throw new Error('config');
    const keyRing = await importLearningCredentialKeyRing(environment.LEARNING_CREDENTIAL_KEYS);
    if (course.provider === 'google_classroom') {
      if (!configured(environment.GOOGLE_CLASSROOM_CLIENT_ID)
        || !configured(environment.GOOGLE_CLASSROOM_CLIENT_SECRET)) throw new Error('config');
      const access = await getGoogleClassroomRosterAccess(db, {
        connectionId: course.connectionId, clientId: environment.GOOGLE_CLASSROOM_CLIENT_ID,
        clientSecret: environment.GOOGLE_CLASSROOM_CLIENT_SECRET, keyRing, fetcher: fetch, nowEpochMs: Date.now(),
      });
      const request = {
        accessToken: access.accessToken, emailAccess: access.emailAccess,
        externalCourseId: course.externalCourseId, fetcher: fetch,
      };
      return Object.freeze({
        emailAccess: access.emailAccess,
        // The class list never shows an address, so it never asks for one.
        list: () => readGoogleClassroomRoster({ ...request, emailAccess: false }),
        find: (externalUserId: string) => readGoogleClassroomParticipant({ ...request, externalUserId }),
      });
    }
    if (!configured(environment.CANVAS_OAUTH_CLIENT_ID) || !configured(environment.CANVAS_OAUTH_CLIENT_SECRET)) {
      throw new Error('config');
    }
    const access = await getCanvasRosterAccess(db, {
      connectionId: course.connectionId, allowedOrigins: readCanvasAllowedOrigins(environment.CANVAS_ALLOWED_ORIGINS),
      clientId: environment.CANVAS_OAUTH_CLIENT_ID, clientSecret: environment.CANVAS_OAUTH_CLIENT_SECRET,
      keyRing, fetcher: fetch, signal: new AbortController().signal, now: Date.now,
    });
    const request = {
      accessToken: access.accessToken, baseUrl: access.baseUrl,
      externalCourseId: course.externalCourseId, fetcher: fetch,
    };
    return Object.freeze({
      emailAccess: false,
      list: () => readCanvasRoster(request),
      find: (externalUserId: string) => readCanvasParticipant({ ...request, externalUserId }),
    });
  } catch {
    // Configuration, credential, and refresh failures share one opaque staff-facing outcome.
    throw new LearningRosterUnavailableError();
  }
}
