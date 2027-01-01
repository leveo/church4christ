import { env } from 'cloudflare:test';
import { teamInviteCases } from './shared/teamInviteCases';

teamInviteCases(() => env.DB, 'd1');
