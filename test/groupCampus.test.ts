import { env } from 'cloudflare:test';
import upgradeGuide from '../docs/upgrade.md?raw';
import { groupCampusCases } from './shared/groupCampusCases';

groupCampusCases(() => env.DB, upgradeGuide);
