// config/schedules.json is the one place a cron expression is decided. These checks
// hold the copies that people read or edit to it: wrangler.jsonc and the docs. (The
// renderer and the doctor read the file; setup-files and setup-doctor test them.)
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import schedules from '../../../config/schedules.json';
import { parseJsoncObject } from '../../../scripts/setup/jsonc.mjs';
import { scheduledCrons } from '../../../scripts/setup/schedules.mjs';

const all = Object.values(schedules).map(({ cron }) => cron);

describe('cron schedules', () => {
  it('gives each schedule its own expression and a known backend', () => {
    expect(new Set(all).size).toBe(all.length);
    for (const schedule of Object.values(schedules) as { cron: string; backend?: string }[]) {
      expect(schedule.cron).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
      expect([undefined, 'd1', 'supabase']).toContain(schedule.backend);
    }
  });

  it('keeps the published schedule: changing one moves real jobs on every installation', () => {
    expect(scheduledCrons('d1')).toEqual(['0 13 * * *', '0 14 * * 4', '0 9 * * *', '0 * * * *', '15,45 * * * *']);
    expect(scheduledCrons('supabase')).toEqual(['0 13 * * *', '0 14 * * 4', '0 * * * *', '15,45 * * * *', '*/5 * * * *']);
  });

  it('declares exactly the D1 triggers in the checked-in wrangler.jsonc', () => {
    const config = parseJsoncObject(readFileSync('wrangler.jsonc', 'utf8'), 'wrangler.jsonc') as any;
    expect(config.vars.DB_BACKEND).toBe('d1');
    expect(config.triggers.crons).toEqual(scheduledCrons('d1'));
  });

  it('tells operators to paste exactly the Supabase triggers', () => {
    const lists = [...readFileSync('docs/supabase-setup.md', 'utf8').matchAll(/"crons": (\[.*?\])/g)].map((match) => JSON.parse(match[1]));
    expect(lists).toEqual([scheduledCrons('supabase')]);
  });

  it('mentions no other cron expression in the docs or diagrams', () => {
    const files = readdirSync('docs', { recursive: true, encoding: 'utf8' }).filter((path) => /\.(?:md|svg)$/.test(path));
    const field = String.raw`(?:\*(?:/\d+)?|\d+(?:[-,/]\d+)*)`;
    const expression = new RegExp(String.raw`(?<![\w*/,.-])${field}(?: ${field}){2} \* ${field}(?![\w*/,-])`, 'g');
    const found = files.flatMap((path) => (readFileSync(`docs/${path}`, 'utf8').match(expression) ?? []).map((cron) => ({ path, cron })));
    // Guards the pattern itself: every schedule is written somewhere in the docs.
    expect(new Set(found.map(({ cron }) => cron))).toEqual(new Set(all));
  });
});
