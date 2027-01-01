---
name: Translation review & update
about: Validate, correct, or propose interface wording without writing code
title: ''
labels: documentation
assignees: ''
---

<!--
Native speakers are especially welcome. You do not need Git or coding knowledge:
describe the language, the current wording, and the suggested phrasing here.
If you prefer to edit the locale files yourself, see docs/i18n.md and open a pull request.
Use fictional demo content only; do not paste real member data.
-->

## Target language

Which language is this about? The 13 supported interface languages are English, Chinese,
Spanish, European Portuguese, Brazilian Portuguese, French, German, Japanese, Korean, Malay, Indonesian,
Vietnamese, and Hindi. If you are proposing a language that is not on that list, name it
and its usual language code if you know it (for example Italian, `it`).

- Language:
- New language? (yes / no):

## Type of update

Check all that apply:

- [ ] Validation / review of an existing translation (wording is already accurate)
- [ ] Fixing unnatural or inaccurate phrasing
- [ ] Theological or church terminology correction
- [ ] Missing translation
- [ ] Proposing a new language

## Where it appears

- Page, screen, or URL (for example the home page, prayer wall, or `/es/sermons`):
- Locale file or key path, if you know it (for example `src/i18n/es.ts`, `nav.home`):
- Screenshot (optional; paste or attach below):

## Current text and suggested native phrasing

You can submit several strings in one issue. If you are validating with no changes, write
that the reviewed wording is already accurate.

| Current text | Suggested native phrasing | Notes |
|---|---|---|
|  |  |  |
|  |  |  |

## Context / reason

Why the suggested phrasing sounds more natural or accurate in a church context. Mention
denomination, region, or tradition if that affects the wording.

## How you would like this applied

- [ ] I would like a maintainer to apply the change
- [ ] I would like to open a pull request myself

## Anything else

Anything else that would help a reviewer, such as a glossary term from
`docs/i18n/glossary.md` or a nearby string that should stay consistent.
