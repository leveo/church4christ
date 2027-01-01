import { env } from 'cloudflare:test';
import type { AppDb } from '../src/lib/appDb';
import { signupExistingProfileSuite } from './support/signupExistingProfileSuite';

signupExistingProfileSuite(() => env.DB as unknown as AppDb, 'd1');
