// Serving slots on D1: the same cases as test/pg/openSlotClaim.test.ts.
import { env } from 'cloudflare:test';
import { defineServingSlotCases } from './shared/servingSlotCases';

defineServingSlotCases('D1', () => env.DB);
