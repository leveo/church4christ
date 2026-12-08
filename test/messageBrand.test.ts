// Organization branding for email and text: the default HTML shell, a custom
// template, the text label and signature, the form, and storage per campus.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  BRAND_KEYS,
  DEFAULT_BRAND,
  DEFAULT_EMAIL_COLOR,
  brandEmail,
  brandSms,
  getMessageBrand,
  parseBrandForm,
  saveMessageBrand,
  smsLabel,
  type BrandContext,
} from '../src/lib/messageBrand';

const CONTEXT: BrandContext = { siteName: 'Grace & Peace Church', origin: 'https://church.example', logoKey: '' };
const MESSAGE = { html: '<p>Hello</p>', text: 'Hello' };

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(values)) fd.set(key, value);
  return fd;
}

describe('brandEmail', () => {
  it('wraps a message in the default shell with the accent color, escaped site name and footer', () => {
    const out = brandEmail(DEFAULT_BRAND, CONTEXT, MESSAGE);
    expect(out.html).toContain('<p>Hello</p>');
    expect(out.html).toContain(`border-top:4px solid ${DEFAULT_EMAIL_COLOR}`);
    expect(out.html).toContain('Grace &amp; Peace Church');
    expect(out.html).not.toContain('Grace & Peace');
    expect(out.text).toBe('Hello\n\n--\nGrace & Peace Church\n');
  });

  it('shows the logo only when one is set, enabled and the origin is https', () => {
    const withLogo = brandEmail(DEFAULT_BRAND, { ...CONTEXT, logoKey: 'uploads/logo.png' }, MESSAGE);
    expect(withLogo.html).toMatch(/<img src="https:\/\/church\.example\/media\/uploads\/logo\.png"/);
    expect(brandEmail({ ...DEFAULT_BRAND, emailLogo: false }, { ...CONTEXT, logoKey: 'uploads/logo.png' }, MESSAGE).html).not.toContain('<img');
    expect(brandEmail(DEFAULT_BRAND, { ...CONTEXT, origin: 'http://localhost', logoKey: 'uploads/logo.png' }, MESSAGE).html).not.toContain('<img');
  });

  it('uses a custom template, filling the slots and escaping everything but the content', () => {
    const brand = {
      ...DEFAULT_BRAND,
      emailColor: '#aa0000',
      emailFooter: '1 Main St <office>',
      emailTemplate: '<div style="color:{{color}}">{{ site }}|{{content}}|{{footer}}|{{logo}}</div>',
    };
    const out = brandEmail(brand, CONTEXT, MESSAGE);
    expect(out.html).toBe('<div style="color:#aa0000">Grace &amp; Peace Church|<p>Hello</p>|1 Main St &lt;office&gt;|</div>');
    expect(out.text).toBe('Hello\n\n--\n1 Main St <office>\n');
  });

  it('leaves a message that is already a whole HTML document as it is', () => {
    const whole = { html: '<!doctype html><html><body>x</body></html>', text: 'x' };
    expect(brandEmail(DEFAULT_BRAND, CONTEXT, whole)).toEqual(whole);
  });
});

describe('text branding', () => {
  it('starts with the label (or the site name) and ends with the signature', () => {
    expect(brandSms(DEFAULT_BRAND, 'Grace Church', ' Service at 10 ')).toBe('Grace Church: Service at 10');
    expect(brandSms({ smsPrefix: 'GCC', smsSignature: '- Pastor Li' }, 'Grace Church', 'Service at 10')).toBe('GCC: Service at 10 - Pastor Li');
    expect(brandSms(DEFAULT_BRAND, '', 'Hi')).toBe('Hi');
    expect(smsLabel({ smsPrefix: '' }, ' Grace Church ')).toBe('Grace Church');
    expect(smsLabel({ smsPrefix: 'GCC' }, 'Grace Church')).toBe('GCC');
  });
});

describe('branding form and storage', () => {
  it('validates the fields and needs {{content}} in a template', () => {
    expect(parseBrandForm(form({ 'brand.email.color': 'blue', 'brand.email.template': '<p>no slot</p>', 'brand.sms.prefix': 'x'.repeat(31) }))).toEqual({
      ok: false,
      errors: { color: 'admin.messages.brandErr.color', template: 'admin.messages.brandErr.template', prefix: 'admin.messages.brandErr.tooLong' },
    });
    expect(parseBrandForm(form({ 'brand.email.color': '#1F4E79', 'brand.email.logo': '1', 'brand.sms.signature': ' God  bless ' }))).toEqual({
      ok: true,
      data: {
        'brand.email.color': '#1f4e79',
        'brand.email.logo': '1',
        'brand.email.footer': '',
        'brand.email.template': '',
        'brand.sms.prefix': '',
        'brand.sms.signature': 'God bless',
      },
    });
  });

  it('saves, reads back and resets to the defaults', async () => {
    expect(await getMessageBrand(env.DB)).toEqual(DEFAULT_BRAND);
    const saved = parseBrandForm(form({ 'brand.email.color': '#223344', 'brand.email.footer': 'See you Sunday', 'brand.sms.prefix': 'GCC' }));
    if (!saved.ok) throw new Error('form should parse');
    await saveMessageBrand(env.DB, saved.data);
    expect(await getMessageBrand(env.DB)).toEqual({
      ...DEFAULT_BRAND,
      emailColor: '#223344',
      emailLogo: false,
      emailFooter: 'See you Sunday',
      smsPrefix: 'GCC',
    });
    const reset = parseBrandForm(form({ reset: '1', 'brand.email.color': 'ignored' }));
    if (!reset.ok) throw new Error('reset should parse');
    expect(Object.keys(reset.data)).toEqual([...BRAND_KEYS]);
    await saveMessageBrand(env.DB, reset.data);
    expect(await getMessageBrand(env.DB)).toEqual(DEFAULT_BRAND);
  });
});
