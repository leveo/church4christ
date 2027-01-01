import { env } from 'cloudflare:test';
import { groupPrivacyCases } from './shared/groupPrivacyCases';

groupPrivacyCases(() => env.DB);
