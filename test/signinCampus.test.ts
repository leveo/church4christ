import { env } from 'cloudflare:test';
import type { AppDb } from '../src/lib/appDb';
import { signinCampusSuite } from './support/signinCampusSuite';

signinCampusSuite(() => env.DB as unknown as AppDb);
