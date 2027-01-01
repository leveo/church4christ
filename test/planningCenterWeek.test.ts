import { env } from 'cloudflare:test';
import { planningCenterWeek } from './planningCenterWeek';

planningCenterWeek(env.DB);
