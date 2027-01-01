import { env } from 'cloudflare:test';
import { leaderContactCases } from './shared/leaderContactCases';

leaderContactCases(() => env.DB);
