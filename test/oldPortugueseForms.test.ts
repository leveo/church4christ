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
    expect(await posted([['title_en', 'Picnic'], ['title_pt', 'Piquenique'], ['body_pt', '']]))
      .toEqual([['title_en', 'Picnic'], ['title_pt-BR', 'Piquenique'], ['body_pt-BR', '']]);
  });

  it('leaves a form of today as it is, also with an empty Brazilian text', async () => {
    const today: [string, string][] = [['title_pt', 'Piquenique europeu'], ['title_pt-BR', ''], ['locale', 'pt']];
    expect(await posted(today)).toEqual(today);
  });

  it('keeps the settings page from turning the site to European Portuguese', () => {
    const old = withBrazilianSettings(form([
      ['locale.enabled_form', '1'], ['locale.enabled', 'en'], ['locale.enabled', 'pt'], ['locale.default', 'pt'], ['site.name.pt', 'Igreja'], ['site.phone', 'pt'],
    ]));
    expect(old.getAll('locale.enabled')).toEqual(['en', 'pt-BR']);
    expect(old.get('locale.default')).toBe('pt-BR');
    expect([old.get('site.name.pt-BR'), old.has('site.name.pt'), old.get('site.phone')]).toEqual(['Igreja', false, 'pt']);
    const today = withBrazilianSettings(form([['locale.enabled_form', '2'], ['locale.enabled', 'pt'], ['locale.default', 'pt'], ['site.name.pt', 'Igreja']]));
    expect([today.getAll('locale.enabled'), today.get('locale.default'), today.get('site.name.pt')]).toEqual([['pt'], 'pt', 'Igreja']);
  });

  it('reads the texts of the page builder and the form builder the same way, and nothing else in them', () => {
    const body = { layout: { blocks: [{ id: 'pt', text: { en: 'Hi', pt: 'Oi' } }] }, questions: [{ options: [{ key: 'pt', labels: { pt: 'Sim' } }], help: { pt: null } }] };
    expect(withBrazilianTexts(body)).toEqual({
      layout: { blocks: [{ id: 'pt', text: { en: 'Hi', 'pt-BR': 'Oi' } }] },
      questions: [{ options: [{ key: 'pt', labels: { 'pt-BR': 'Sim' } }], help: { 'pt-BR': null } }],
    });
    const today = { ...body, ...SPLIT_PORTUGUESE };
    expect(withBrazilianTexts(today)).toEqual(today);
    expect(withBrazilianTexts(null)).toBeNull();
  });
});
