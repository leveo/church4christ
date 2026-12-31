import { learningSyntheticEnrollmentId, learningValidation, type LearningProviderKind } from './learningModel';

/** Beyond this many single entries, everything of that kind is kept instead of naming each one. */
const MAX_NAMED = 200;
const MAX_COUNT = 100_000;

/** One line of the keep-list, in the column order the finalization statements read. */
export type LearningKeptRow = readonly [
  scope: 'activity' | 'activities' | 'withheld' | 'person' | 'resource' | 'submission',
  first: string | null,
  second: string | null,
];

export interface LearningLeftOutSummary {
  readonly skippedCount: number;
  readonly withheldCount: number;
  /** Items the provider did not say anything readable about who may see them. */
  readonly unknownAudienceCount: number;
  /** Linked people whose assignment status is left for the next synchronization. */
  readonly postponedCount: number;
  /** The person the next synchronization starts with, or null when nobody was postponed. */
  readonly continueFrom: number | null;
  readonly kept: readonly LearningKeptRow[];
}

export const NOTHING_LEFT_OUT: LearningLeftOutSummary = Object.freeze({
  skippedCount: 0, withheldCount: 0, unknownAudienceCount: 0, postponedCount: 0, continueFrom: null, kept: Object.freeze([]),
});

/**
 * What one reading of a class left out.
 *
 * - Skipped: the row could not be read. It is counted, and whatever an earlier synchronization
 *   stored for it stays, because an unreadable answer says nothing about it.
 * - Withheld: the row is not for the whole class, or nobody can tell. The two are counted apart,
 *   because staff look for the reason in different places. Neither is stored, and both are removed
 *   if they were stored before. When such a row cannot be named, any stored item of its list could
 *   be the one, so nothing of that list is kept for being unreadable.
 *
 * Ids of a class member are kept only when that person is linked, so nothing here names a classmate.
 */
export class LearningLeftOut {
  #skipped = 0;
  #withheld = 0;
  #unknownAudience = 0;
  #work = 0;
  readonly #activities = new Set<string>();
  readonly #activityPrefixes = new Set<string>();
  readonly #withheldActivities = new Set<string>();
  readonly #prefixesWithUnknownWithheld = new Set<string>();
  readonly #people = new Set<string>();
  #everyone = false;
  readonly #resources = new Map<string, readonly [string, string | null]>();
  readonly #submissions = new Map<string, readonly [string | null, string | null]>();

  constructor(
    private readonly provider: LearningProviderKind,
    /** Provider accounts linked to a person here; null when the caller has no use for the difference. */
    private readonly linked: ReadonlySet<string> | null = null,
  ) {}

  /** False only for an account that is known not to be linked: its rows are not needed at all. */
  needs(externalUserId: string | null): boolean {
    return externalUserId === null || this.linked === null || this.linked.has(externalUserId);
  }

  get skippedCount(): number { return this.#skipped; }

  /** Work that was left out here, and that the list of submissions can still contain. */
  get leftOutWork(): number { return this.#work; }

  /** A row this application has never stored anything for, so there is nothing to keep. */
  skipped(): void { this.#skipped += 1; }

  /** `kind` is the beginning that all activity ids of this list share, such as "coursework:". */
  skippedActivity(kind: string, externalActivityId: string | null): void {
    this.#skipped += 1;
    if (kind !== 'material:') this.#work += 1;
    if (externalActivityId === null) this.#activityPrefixes.add(kind);
    else this.#activities.add(externalActivityId);
    if (this.#activities.size > MAX_NAMED) {
      for (const id of this.#activities) this.#activityPrefixes.add(id.slice(0, id.indexOf(':') + 1));
      this.#activities.clear();
    }
  }

  /** Everything whose id begins like this stays, for a row that names only a part of its id. */
  skippedActivitiesOf(prefix: string): void {
    this.#skipped += 1;
    this.#work += 1;
    this.#activityPrefixes.add(prefix);
  }

  withheldActivity(kind: string, externalActivityId: string | null, audienceKnown: boolean): void {
    if (audienceKnown) this.#withheld += 1;
    else this.#unknownAudience += 1;
    if (kind !== 'material:') this.#work += 1;
    if (externalActivityId === null) this.#prefixesWithUnknownWithheld.add(kind);
    else this.#withheldActivities.add(externalActivityId);
  }

  /** An item that is never stored, so there is nothing to remove either. */
  withheld(): void { this.#withheld += 1; }

  skippedPerson(externalUserId: string | null): void {
    if (!this.needs(externalUserId)) return;
    this.#skipped += 1;
    if (externalUserId === null) this.#everyone = true;
    else this.#people.add(externalUserId);
  }

  skippedResource(externalActivityId: string, externalResourceId: string | null): void {
    this.#skipped += 1;
    this.#resources.set(JSON.stringify([externalActivityId, externalResourceId]), [externalActivityId, externalResourceId]);
  }

  skippedSubmission(externalActivityId: string | null, externalUserId: string | null): void {
    if (!this.needs(externalUserId)) return;
    const key = JSON.stringify([externalActivityId, externalUserId]);
    // A read that starts again with fewer people meets the same row a second time.
    if (externalActivityId === null || externalUserId === null || !this.#submissions.has(key)) this.#skipped += 1;
    this.#submissions.set(key, [externalActivityId, externalUserId]);
  }

  summary(externalCourseId: string): LearningLeftOutSummary {
    const enrollment = (externalUserId: string | null): string | null => externalUserId === null
      ? null : learningSyntheticEnrollmentId({ provider: this.provider, externalCourseId, externalUserId });
    const kept: LearningKeptRow[] = [...this.#activities].map((id) => ['activity', id, null]);
    // An item that is not for everyone but cannot be named could be any of the stored ones.
    const prefixes = [...this.#activityPrefixes].filter((prefix) => (
      ![...this.#prefixesWithUnknownWithheld].some((kind) => prefix.startsWith(kind))
    ));
    kept.push(...prefixes.map((prefix): LearningKeptRow => ['activities', prefix, null]));
    if (prefixes.length > 0) {
      kept.push(...[...this.#withheldActivities].map((id): LearningKeptRow => ['withheld', id, null]));
    }
    if (this.#everyone || this.#people.size > MAX_NAMED) kept.push(['person', null, null]);
    else kept.push(...[...this.#people].map((id): LearningKeptRow => ['person', enrollment(id), null]));
    if (this.#resources.size > MAX_NAMED) kept.push(['resource', null, null]);
    else kept.push(...[...this.#resources.values()].map(([activity, id]): LearningKeptRow => ['resource', activity, id]));
    if (this.#submissions.size > MAX_NAMED) kept.push(['submission', null, null]);
    else {
      kept.push(...[...this.#submissions.values()].map(
        ([activity, person]): LearningKeptRow => ['submission', activity, enrollment(person)],
      ));
    }
    return Object.freeze({
      skippedCount: Math.min(this.#skipped, MAX_COUNT),
      withheldCount: Math.min(this.#withheld, MAX_COUNT),
      unknownAudienceCount: Math.min(this.#unknownAudience, MAX_COUNT),
      postponedCount: 0, continueFrom: null,
      kept: Object.freeze(kept),
    });
  }
}

const encoder = new TextEncoder();

/**
 * A title or name as it can be stored: control characters become spaces, a broken character is
 * replaced, and a text that is too long is cut between two characters and ends with "…".
 * Google allows titles of 3,000 and course names of 750 characters.
 */
export function learningLabel(value: unknown, maximumBytes: number): string {
  if (typeof value !== 'string') return learningValidation.invalid();
  const clean = [...value].map((character) => {
    const code = character.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return '\ufffd';
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : character;
  }).join('').trim();
  if (clean === '') return learningValidation.invalid();
  if (encoder.encode(clean).byteLength <= maximumBytes) return clean;
  const room = maximumBytes - encoder.encode('…').byteLength;
  let bytes = 0;
  let text = '';
  for (const character of clean) {
    bytes += encoder.encode(character).byteLength;
    if (bytes > room) break;
    text += character;
  }
  return `${text.trimEnd()}…`;
}

/** The value, or null when it cannot be read. */
export function readable<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}
