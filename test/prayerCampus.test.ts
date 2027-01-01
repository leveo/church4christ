import { env } from 'cloudflare:test';
import upgradeGuide from '../docs/upgrade.md?raw';
import { prayerCampusCases } from './shared/prayerCampusCases';

prayerCampusCases(() => env.DB, upgradeGuide);
