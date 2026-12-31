import { env } from 'cloudflare:test';
import type { AppDb } from '../src/lib/appDb';
import { signupReviewSuite } from './support/signupReviewSuite';

signupReviewSuite(() => env.DB as unknown as AppDb, 'd1');
