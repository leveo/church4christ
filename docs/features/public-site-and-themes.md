# The public website and themes

## What it does

This is the part of the site everyone can see without signing in: your home page,
service times, news, sermons, the weekly bulletin, events, ministries, staff bios,
articles, and a prayer request form. It is your church's front door on the web.

Every public page comes in each language that your church turns on, out of 13 with
English and Chinese among them, and a visitor's browser decides which one to show first.
Someone can switch languages at any time in the header, and the page they were reading
stays the same page, just in the other language. Where your team has not written a text in
a language, the page shows it in the default language of your site, or else in English.
The blocks of pages made with the [page builder](page-builder.md) have English and Chinese text only: every other
language shows the English text, and a heading, text or button without English text is left out there. So fill in the
English text of these pages too.

The whole site's look — colors, fonts, light or dark — comes from a single choice
called a **theme**. Three themes ship ready to use, and an admin can switch between
them from the settings page. There is nothing to rebuild or redeploy: pick a theme,
save, and the next page anyone loads wears the new colors.

## How your team uses it

**The home page.** This is what most visitors see first. It carries your hero image,
a rotating news ticker, upcoming events, service times, and a short prayer form.

![The English home page](../images/public/home-en.png)

Here is the same home page in Chinese. The content is written once per language, so
nothing is machine-translated — your team controls both.

![The Chinese home page](../images/public/home-zh.png)

**The rest of the public site.** The header menu leads to the sermon archive, the
weekly bulletin, events, ministries, staff bios, articles, and pages like "Plan a
Visit." These surfaces are covered together in this guide and share the same header,
footer, language controls, and theme.

When many modules are enabled, the desktop header groups destinations into **Welcome**,
**Explore**, **Connect**, and **Get Involved** dropdowns instead of adding one top-level
item per feature. Custom pages and external links fall under **More**. Empty groups are
omitted, while the order chosen in Admin → Navigation remains intact inside each group.
On mobile, the same groups become easy-to-scan sections in the menu.

![The grouped desktop navigation with Connect expanded](../images/public/grouped-navigation.png)

![The sermon archive](../images/public/sermons.png)

| Events | Ministries | Staff |
|---|---|---|
| ![The public events page with event cards](../images/public/events.png) | ![The public ministries directory](../images/public/ministries.png) | ![The public staff directory](../images/public/staff.png) |
| Articles | Plan a Visit | |
| ![The public articles archive](../images/public/articles.png) | ![The public Plan a Visit page](../images/public/visit.png) | |

**Choosing a theme.** Three themes are included. Each one also has a light and a dark
version, so there are six looks in total. You do not design these yourself; you pick
the one that fits your church.

| Theme | Light | Dark |
|---|---|---|
| **Sanctuary** (the default — warm blue and gold) | ![Sanctuary light](../images/themes/home-sanctuary-light.png) | ![Sanctuary dark](../images/themes/home-sanctuary-dark.png) |
| **Harvest** (earthy, warmer tones) | ![Harvest light](../images/themes/home-harvest-light.png) | ![Harvest dark](../images/themes/home-harvest-dark.png) |
| **Midnight** (dark-first, high contrast) | ![Midnight light](../images/themes/home-midnight-light.png) | ![Midnight dark](../images/themes/home-midnight-dark.png) |

**Switching live.** An admin opens the settings page, picks a theme and a default
light/dark mode, and saves. That writes one small setting, and every page picks it up
on its next load — no waiting, no technical steps. Visitors can still flip between
light and dark for themselves using the toggle in the footer.

![The admin settings page with the theme picker](../images/admin/settings.png)

**Good to know:**

- Colors, fonts, and spacing all come from the theme, so you never end up with mismatched shades
  across pages — the whole site stays consistent by design.
- Want colors that match your church exactly rather than one of the three presets? That is a small
  developer task: adjust the theme's color file and rebuild. An AI assistant like Claude Code can
  do it — point it at this repo and ask (see the main README's "Build it with an AI assistant").
- Photos are not required. The site ships with original illustrated placeholder art, so it looks
  finished on day one; swap in your own photography whenever you are ready.

## How it fits together

The picture below shows the two flows on this page: how a visitor's request finds the
right language, and how the one saved theme restyles the entire site.

![How a page request is routed and how the theme is applied](../images/diagrams/public-site-and-themes.svg)

## For developers

- **Layout & pages:** `src/layouts/Base.astro` sets `<html data-theme data-mode lang>`
  and includes a tiny inline script that avoids a dark-mode flash. Public routes live
  under `src/pages/[locale]/`.
- **Theme resolution:** `src/lib/theme.ts` (`getActiveTheme`, per-isolate cached) reads
  the `theme.name` / `theme.default_mode` rows via `src/lib/settings.ts`.
- **Design tokens:** `design/themes/{sanctuary,harvest,midnight}.json` are the source of
  truth; `scripts/build-tokens.mjs` compiles them into `src/styles/tokens.generated.css`
  (all three themes × light/dark), and `scripts/check-tokens.mjs` fails the build on any
  raw hex/font literal in `src/`. Components use semantic utilities only (`bg-primary`,
  `text-ink-muted`), wired up in `src/styles/base.css`.
- **Locale routing:** `src/lib/locales.ts` (`pickLocaleFromHeader`, `localePath`) and the
  redirect in `src/middleware.ts`.
- **Navigation grouping:** `src/lib/nav.ts` assigns built-in localized paths to stable
  audience groups and sends custom or external links to More; `src/components/Header.astro`
  renders the desktop disclosures and mobile sections.
- **Tests:** `test/theme.test.ts`, `test/themeMeta.test.ts`, `test/tokens.test.ts`,
  `test/locales.test.ts`, `test/nav.test.ts`, and `test/headerNavigation.test.ts`; the
  end-to-end home-render checks live in `test/e2e/`.
