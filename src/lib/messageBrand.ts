// Organization branding for outgoing messages. Every email goes out in one
// branded HTML shell (the organization's name, logo and color, and a footer),
// which each campus can adjust or replace with its own HTML template. Text
// messages start with the organization's name (or a shorter label) and can end
// with a signature. Values live in the campus settings (the scoped settings
// table), so each campus brands its own messages; nothing here is secret.
import type { AppDb } from './appDb';
import { mediaPath } from './mediaRef';
import { getLogoImageKey, getSettings, setSettings } from './settings';

// Local copy of email.escapeHtml: email.ts imports this module, so importing it back would be circular.
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const BRAND_KEYS = [
  'brand.email.color',
  'brand.email.logo',
  'brand.email.footer',
  'brand.email.template',
  'brand.sms.prefix',
  'brand.sms.signature',
] as const;
export type BrandKey = (typeof BRAND_KEYS)[number];

export interface MessageBrand {
  /** Accent color of the email header bar and links, #rrggbb. */
  emailColor: string;
  /** Show the site logo (Settings → Identity) in the email header. */
  emailLogo: boolean;
  /** Plain-text footer under every email; empty uses the site name. */
  emailFooter: string;
  /** Custom HTML shell with {{content}}; empty uses the default shell. */
  emailTemplate: string;
  /** Label every text starts with; empty uses the site name. */
  smsPrefix: string;
  /** Optional words at the end of every text, such as a sign-off. */
  smsSignature: string;
}

/** The default accent: a deep blue that reads well on white in every mail app. */
export const DEFAULT_EMAIL_COLOR = '#1f4e79'; /* tokens-ok */ // email HTML cannot use CSS variables
const HEX = /^#[0-9a-fA-F]{6}$/;
export const MAX_TEMPLATE_LENGTH = 20_000;
export const MAX_FOOTER_LENGTH = 500;
export const MAX_SMS_PREFIX_LENGTH = 30;
export const MAX_SMS_SIGNATURE_LENGTH = 60;

export const DEFAULT_BRAND: MessageBrand = {
  emailColor: DEFAULT_EMAIL_COLOR,
  emailLogo: true,
  emailFooter: '',
  emailTemplate: '',
  smsPrefix: '',
  smsSignature: '',
};

export async function getMessageBrand(db: AppDb): Promise<MessageBrand> {
  const s = await getSettings(db, [...BRAND_KEYS]);
  const color = (s['brand.email.color'] ?? '').trim();
  return {
    emailColor: HEX.test(color) ? color.toLowerCase() : DEFAULT_EMAIL_COLOR,
    emailLogo: (s['brand.email.logo'] ?? '1') !== '0',
    emailFooter: (s['brand.email.footer'] ?? '').trim(),
    emailTemplate: (s['brand.email.template'] ?? '').trim(),
    smsPrefix: (s['brand.sms.prefix'] ?? '').trim(),
    smsSignature: (s['brand.sms.signature'] ?? '').trim(),
  };
}

export async function saveMessageBrand(db: AppDb, values: Record<BrandKey, string>): Promise<void> {
  await setSettings(db, values);
}

export type BrandFormField = 'color' | 'footer' | 'template' | 'prefix' | 'signature';
export type BrandFormResult =
  | { ok: true; data: Record<BrandKey, string> }
  | { ok: false; errors: Partial<Record<BrandFormField, string>> };

/** Validate the branding form (field names brand.*). A reset clears every value back to the defaults. */
export function parseBrandForm(fd: FormData): BrandFormResult {
  const field = (name: string) => String(fd.get(name) ?? '').trim();
  if (fd.get('reset') === '1') {
    return { ok: true, data: Object.fromEntries(BRAND_KEYS.map((key) => [key, ''])) as Record<BrandKey, string> };
  }
  const color = field('brand.email.color');
  const footer = field('brand.email.footer');
  const template = String(fd.get('brand.email.template') ?? '').replace(/\r\n/g, '\n').trim();
  const prefix = field('brand.sms.prefix').replace(/\s+/g, ' ');
  const signature = field('brand.sms.signature').replace(/\s+/g, ' ');
  const errors: Partial<Record<BrandFormField, string>> = {};
  if (color && !HEX.test(color)) errors.color = 'admin.messages.brandErr.color';
  if (footer.length > MAX_FOOTER_LENGTH) errors.footer = 'admin.messages.brandErr.tooLong';
  if (template && !template.includes('{{content}}')) errors.template = 'admin.messages.brandErr.template';
  if (template.length > MAX_TEMPLATE_LENGTH) errors.template = 'admin.messages.brandErr.tooLong';
  if (prefix.length > MAX_SMS_PREFIX_LENGTH || signature.length > MAX_SMS_SIGNATURE_LENGTH) {
    errors[prefix.length > MAX_SMS_PREFIX_LENGTH ? 'prefix' : 'signature'] = 'admin.messages.brandErr.tooLong';
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      'brand.email.color': color.toLowerCase(),
      'brand.email.logo': fd.get('brand.email.logo') ? '1' : '0',
      'brand.email.footer': footer,
      'brand.email.template': template,
      'brand.sms.prefix': prefix,
      'brand.sms.signature': signature,
    },
  };
}

/** What a branded email needs besides the brand itself. */
export interface BrandContext {
  siteName: string;
  /** Absolute site origin for the logo, such as https://example.org; empty hides the logo. */
  origin: string;
  /** R2 key of the site logo, or empty. */
  logoKey: string;
}

/** Load the brand and its context for one campus database, for a send loop to reuse. */
export async function loadBrandContext(db: AppDb, siteName: string, origin: string): Promise<{ brand: MessageBrand; context: BrandContext }> {
  const [brand, logoKey] = await Promise.all([getMessageBrand(db), getLogoImageKey(db)]);
  return { brand, context: { siteName, origin, logoKey } };
}

function logoUrl(brand: MessageBrand, context: BrandContext): string {
  if (!brand.emailLogo || !context.logoKey || !/^https:\/\//.test(context.origin)) return '';
  const path = mediaPath(context.logoKey);
  if (!path) return '';
  if (/^https:\/\//.test(path)) return path;
  // Only a site-relative path is joined to the origin; anything else is not a logo we can link.
  return path.startsWith('/') && !path.startsWith('//') ? `${context.origin.replace(/\/+$/, '')}${path}` : '';
}

/** True when the HTML is already a whole document, which is sent as it is. */
export function isWholeDocument(html: string): boolean {
  return /<html[\s>]|<!doctype/i.test(html);
}

/**
 * Wrap a message's HTML body in the organization's shell. A custom template gets
 * {{content}} (the body, as is), and {{site}}, {{footer}}, {{color}} and {{logo}}
 * (escaped). The plain-text part gets the footer line.
 */
export function brandEmail(
  brand: MessageBrand,
  context: BrandContext,
  message: { html: string; text: string },
): { html: string; text: string } {
  if (isWholeDocument(message.html)) return message;
  const site = context.siteName.trim();
  const footer = brand.emailFooter || site;
  const logo = logoUrl(brand, context);
  const text = footer ? `${message.text.replace(/\s+$/, '')}\n\n--\n${footer}\n` : message.text;
  if (brand.emailTemplate) {
    const html = brand.emailTemplate.replace(/\{\{\s*(content|site|footer|color|logo)\s*\}\}/g, (_, name: string) => {
      if (name === 'content') return message.html;
      if (name === 'site') return escapeHtml(site);
      if (name === 'footer') return escapeHtml(footer);
      if (name === 'color') return brand.emailColor;
      return escapeHtml(logo);
    });
    return { html, text };
  }
  const color = brand.emailColor;
  const header = logo
    ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(site)}" height="40" style="display:block;height:40px;width:auto;border:0">`
    : `<span style="font-size:18px;font-weight:700;color:#ffffff">${escapeHtml(site)}</span>`; /* tokens-ok */
  const headerBackground = logo ? '#ffffff' : color; /* tokens-ok */
  const html = [
    `<div style="margin:0;padding:24px 12px;background:#f4f5f7">`, /* tokens-ok */
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;border-collapse:collapse;background:#ffffff;border-radius:8px;overflow:hidden;border-top:4px solid ${color}">`, /* tokens-ok */
    `<tr><td style="padding:20px 28px;background:${headerBackground}">${header}</td></tr>`,
    `<tr><td style="padding:8px 28px 24px;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:16px;line-height:1.55;color:#1f2937">${message.html}</td></tr>`, /* tokens-ok */
    footer
      ? `<tr><td style="padding:16px 28px;border-top:1px solid #e5e7eb;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:13px;line-height:1.5;color:#6b7280">${escapeHtml(footer)}</td></tr>` /* tokens-ok */
      : '',
    '</table></div>',
  ].join('');
  return { html, text };
}

/** A text message with the organization's label in front and its signature at the end. */
export function brandSms(brand: Pick<MessageBrand, 'smsPrefix' | 'smsSignature'>, siteName: string, body: string): string {
  const label = brand.smsPrefix || siteName.trim();
  const text = body.trim();
  const signed = brand.smsSignature ? `${text} ${brand.smsSignature}` : text;
  return label ? `${label}: ${signed}` : signed;
}

/** The label planning texts put in their {site} slot. */
export function smsLabel(brand: Pick<MessageBrand, 'smsPrefix'>, siteName: string): string {
  return brand.smsPrefix || siteName.trim();
}
