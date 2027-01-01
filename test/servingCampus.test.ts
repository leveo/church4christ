import { env } from 'cloudflare:test';
import { describe } from 'vitest';
import { servingCampusCases } from './shared/servingCampusCases';

describe('serving in two campuses (D1)', () => servingCampusCases(() => env.DB));
