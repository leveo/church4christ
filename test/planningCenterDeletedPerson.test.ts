import { env } from 'cloudflare:test';
import { planningCenterDeletedPerson } from './planningCenterDeletedPerson';

planningCenterDeletedPerson(env.DB);
