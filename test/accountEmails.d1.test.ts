// Account emails on D1: the same cases as test/pg/accountEmails.pg.test.ts.
import { env } from 'cloudflare:test';
import { defineAccountEmailCases } from './shared/accountEmailCases';

defineAccountEmailCases('D1', () => env.DB, () => ({ DB: env.DB }));
