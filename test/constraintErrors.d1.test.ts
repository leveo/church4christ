// How real D1 constraint errors are classified (cases shared with Postgres in test/shared/constraintErrorCases.ts).
import { env } from 'cloudflare:test';
import { defineConstraintErrorCases } from './shared/constraintErrorCases';

defineConstraintErrorCases('d1', () => env.DB);
