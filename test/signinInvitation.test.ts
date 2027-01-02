import { env } from 'cloudflare:test';
import type { AppDb } from '../src/lib/appDb';
import { signinInvitationSuite } from './support/signinInvitationSuite';

signinInvitationSuite(() => env.DB as unknown as AppDb);
