// Pages that staff opened before Portuguese was split, saved after it.
import { describe, expect, it } from 'vitest';
import { readFormData } from '../src/lib/http';
import { SPLIT_PORTUGUESE, withBrazilianSettings, withBrazilianTexts } from '../src/lib/oldPortugueseForms';

const form = (entries: [string, string][]) => {
  const fd = new FormData();
  for (const [key, value] of entries) fd.append(key, value);
  return fd;
};
const posted = async (entries: [string, string][]) =>
  [...(await readFormData(new Request('https://x.test/', { method: 'POST', body: form(entries) })))!.entries()];

describe('forms from before the split', () => {
  it('reads <field>_pt as Brazilian when the form knows no pt-BR', async () => {
    expect(await posted([['title_en', 'Picnic'], ['title_pt', 'Piquenique'], ['body_en', '']]))
      .toEqual([['title_en', 'Picnic'], ['body_en', ''], ['title_pt-BR', 'Piquenique']]);
  });

  it('leaves out an empty <field>_pt, which the older version may not have been able to show', async () => {
    expect(await posted([['name_en', 'Choir'], ['name_pt', '']])).toEqual([['name_en', 'Choir']]);
  });

  it('leaves a form of today as it is, also with an empty Brazilian text', async () => {
    const today: [string, string][] = [['title_pt', 'Piquenique europeu'], ['title_pt-BR', ''], ['locale', 'pt']];
    expect(await posted(today)).toEqual(today);
  });

  it('keeps the settings page from turning the site to European Portuguese', () => {
    const old = withBrazilianSettings(form([
      ['locale.enabled_form', '1'], ['locale.enabled', 'en'], ['locale.enabled', 'pt'], ['locale.default', 'pt'], ['site.name.pt', 'Igreja'], ['site.phone', 'pt'],
    ]), { enabled: ['en', 'pt-BR'], default: 'en' });
    expect(old.getAll('locale.enabled')).toEqual(['en', 'pt-BR']);
    expect(old.get('locale.default')).toBe('pt-BR');
    expect([old.get('site.name.pt-BR'), old.has('site.name.pt'), old.get('site.phone')]).toEqual(['Igreja', false, 'pt']);
    const today = withBrazilianSettings(form([['locale.enabled_form', '2'], ['locale.enabled', 'pt'], ['locale.default', 'pt'], ['site.name.pt', 'Igreja']]), { enabled: ['en', 'pt-BR'], default: 'en' });
    expect([today.getAll('locale.enabled'), today.get('locale.default'), today.get('site.name.pt')]).toEqual([['pt'], 'pt', 'Igreja']);
  });

  it('keeps Brazilian on, and the church name, when the settings page was opened without them in the older version', () => {
    const open = () => form([['locale.enabled_form', '1'], ['locale.enabled', 'en'], ['locale.enabled', 'es'], ['locale.default', 'en'], ['site.name.pt', '']]);
    const kept = withBrazilianSettings(open(), { enabled: ['pt-BR', 'en'], default: 'pt-BR' });
    expect([kept.getAll('locale.enabled'), kept.get('locale.default'), kept.has('site.name.pt-BR'), kept.has('site.name.pt')])
      .toEqual([['en', 'es', 'pt-BR'], 'pt-BR', false, false]);
    const without = withBrazilianSettings(open(), { enabled: ['en'], default: 'en' });
    expect([without.getAll('locale.enabled'), without.get('locale.default')]).toEqual([['en', 'es'], 'en']);
  });

  it('reads the texts of the page builder and the form builder the same way, and nothing else in them', () => {
    const body = { layout: { blocks: [{ id: 'pt', text: { en: 'Hi', pt: 'Oi' } }] }, questions: [{ options: [{ key: 'pt', labels: { pt: 'Sim' } }], help: { en: 'Yes', pt: '' } }] };
    expect(withBrazilianTexts(body)).toEqual({
      layout: { blocks: [{ id: 'pt', text: { en: 'Hi', 'pt-BR': 'Oi' } }] },
      questions: [{ options: [{ key: 'pt', labels: { 'pt-BR': 'Sim' } }], help: { en: 'Yes' } }],
    });
    const today = { ...body, ...SPLIT_PORTUGUESE };
    expect(withBrazilianTexts(today)).toEqual(today);
    expect(withBrazilianTexts(null)).toBeNull();
  });
});
