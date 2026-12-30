import { env } from 'cloudflare:test';
import { describe } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { learningLinkSuite } from './support/learningLinkSuite';

describe('Learning programs and participant links (D1)', () => {
  learningLinkSuite(() => env.DB as AppDb);
});
