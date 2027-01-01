import { env } from 'cloudflare:test';
import upgradeGuide from '../docs/upgrade.md?raw';
import { newcomerCardCases } from './shared/newcomerCardCases';

newcomerCardCases(() => env.DB, 'd1', upgradeGuide);
