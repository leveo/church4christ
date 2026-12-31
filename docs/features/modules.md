# Modules (switch off what you don't need)

## What it does

Church4Christ can ship with bulletins, sermons, a prayer wall, volunteer scheduling,
events, articles, and more. That is a lot for a church that just
wants a simple site with service times and a sermon archive. **Modules** let you keep
only the parts you use.

Each capability is a **module** you can switch off from one panel in Settings. When a
module is off, it disappears from the whole site: its navigation links, its pages, its
home-page sections, and even its background emails. Nothing is deleted — the content and
history stay exactly where they are — so if you change your mind, you flip the switch back
on and everything returns. New churches start with a smaller, less intimidating site;
established churches can turn features on as they grow into them.

New setup records an explicit on/off row for every module based on the selected preset or
custom feature list. Older installations remain compatible: a legacy missing row defaults
to on. Turning a module off never touches the always-on core: the home page, visit and about
pages, staff directory, the `/give` page, sign-in, settings, and the nightly backup are
always present.

## How your team uses it

**The Modules panel.** An admin opens **Settings** and scrolls to **Modules**. Each
capability is a checkbox, grouped into Content, Community, and Volunteering. Uncheck the
ones you do not need and click **Save modules** — the change takes effect immediately.

![The Modules panel in Settings](../images/admin/settings-modules.png)

**The 26 modules:**

<!-- capabilities:start -->
| Key | English | 中文 | Required database |
|---|---|---|---|
| `bulletins` | Bulletins | 周报 | Either |
| `sermons` | Sermons | 讲道 | Either |
| `prayer-sheets` | Prayer Sheets | 祷告单 | Either |
| `prayer-wall` | Prayer Wall | 祷告墙 | Either |
| `events` | Events | 活动 | Either |
| `serve` | Volunteer Scheduling | 服事排班 | Either |
| `gifts` | Spiritual Gifts | 恩赐探索 | Either |
| `testimonies` | Testimonies | 见证 | Either |
| `articles` | Articles | 文章 | Either |
| `fellowships` | Fellowships | 团契 | Either |
| `groups` | Groups | 小组 | Either |
| `people` | People & Households | 会友与家庭 | Either |
| `children` | Children Check-in | 儿童报到 | Either |
| `attendance` | Service Attendance | 崇拜出席 | Either |
| `newcomers` | Newcomer Follow-up | 新朋友跟进 | Either |
| `activity-score` | Activity Score | 活跃度评分 | Either |
| `page-builder` | Page Builder | 页面编辑器 | Either |
| `portal` | Member Portal | 会友平台 | Either |
| `giving` | Giving | 奉献 | Supabase |
| `registration` | Registration | 活动报名 | Either |
| `learning` | Learning | 学习 | Either |
| `planning` | Service Planning | 服事流程 | Either |
| `event-logistics` | Event Logistics | 活动后勤 | Either |
| `pledges` | Pledges | 认献 | Either |
| `missions` | Missions | 宣教 | Either |
| `announcements` | Announcements | 公告通知 | Either |
<!-- capabilities:end -->

The `learning` module depends on `people`, works on either database, and is enabled by the
Website + Community and Full Church presets (not Website). Custom setup must select People with
Learning. Enabling the checkbox only opens the feature boundary: an operator must still configure
the credential key ring, and staff must authorize Google Classroom or Canvas, create a program, map
courses, link participants, and sync. The Learning page lists these steps and what is left.
For the `learning` provider/privacy boundary and screenshots, see **[Learning](learning.md)** and
the [deployment runbook](../deploy.md#learning-module-and-shared-credential-key-ring).

The `event-logistics` module adds rooms, tables, and small groups to Registration events. It
depends on `registration`, works on either database, and is off by default: no preset includes
it, and upgraded sites keep it off until an admin ticks it. It works only while Registration is
on too.
Each event then turns on the parts it needs. See **[Event logistics](event-logistics.md)**.

**Giving needs the Supabase database, and so does paid Registration.** Giving runs
only on the optional **Supabase** backend (see
[`docs/supabase-setup.md`](../supabase-setup.md)) — a church on the default Cloudflare **D1**
database sees its checkbox **greyed out** in the Modules panel with a note explaining
why, and its pages simply do not exist (404) on D1. **Registration** runs on D1 for free events;
the price field is disabled there, and an upgraded D1 church keeps it off until an admin enables it. Member Portal runs on either
database; on D1 its event-related parts (event-scope prayers, event administrators, and
"My registrations") stay hidden until Registration is enabled. Every
other module works the same on either database.

**What happens when a module is off.** The capability is hidden everywhere at once, not
half-removed:

- Its **navigation links vanish** from the header and footer, and its **cards leave the
  admin dashboard** — nobody sees a button that would only say "not allowed."
- Its **pages return "not found" (404)** for everyone, whether they are signed in or not,
  and whether the page is public or in the admin area. There is no back door.
- Its **automatic emails stop** — turn Serve off and the weekly serving reminders and
  digest simply do not send.
- Its **content is kept**. Bulletins, sermons, and every other record stay in the
  database untouched. **Flip the module back on and every page, link, and email returns**
  exactly as it was.

**Soft-degrade: a module takes its cross-links with it.** Modules are not islands — some
features point at each other, and turning one off tidies up those references too, so you
never get a link to a page that no longer exists:

- Turn **Events off** and the home page's **announcements strip and events section
  disappear** along with the events pages.
- Turn **Serve off** and the **ministries directory** (and its navigation link) is hidden
  with it, since ministries live inside the serve module.
- Turn **Gifts off** and the serve landing page **stops showing the gifts-quiz call to
  action** — the rest of scheduling keeps working.
- Turn **Serve off** but leave the gifts quiz on and the quiz still runs, just **without
  the ministry recommendations** that would point people at teams.
- **Service Attendance** works without Serve and keeps using existing service types. Turn
  **Children off** and Attendance hides its check-in link editor, while historical aggregate
  reports and CSV remain readable. See [Service attendance](service-attendance.md).

The Full Church preset enables 21 modules (every module except Service Planning, Event
Logistics, Pledges, Missions and Announcements, which you switch on separately in **Settings → Modules**); Website enables 8; Website + Community
enables 18 of the 19 modules that are compatible with D1 (Member Portal is selected separately). Custom setup can select individual
modules.

**Public dates.** Some modules are used for a season: a pledge campaign, or a mission page
shown while a trip is being prayed for. [Pledges](pledges.md) and [Missions](missions.md) have
two optional dates under their checkbox, **Public from** and **Public until** (both inclusive, in
the church's time zone). Outside those dates the module's public pages return "not found" and its
menu link is hidden, while its admin pages stay open so the team can prepare beforehand and follow
up afterwards. The card says whether the public pages are showing now. Leave both dates empty to
keep the pages public whenever the module is on. The on/off checkbox still switches everything,
admin included.

## How it fits together

One panel writes a simple on/off setting per module. On every request the site reads that
set of enabled modules and reacts: an enabled module shows its nav links, opens its pages,
and runs its crons; a disabled one hides its links, returns 404 for its pages, and skips
its crons. Nothing is erased, so the switch is fully reversible, and cross-links
soft-degrade so an off module never leaves a dangling reference.

![How a module switches its navigation, pages, and crons on or off](../images/diagrams/modules.svg)

## For developers

- **Registry:** `config/capabilities.json` is the canonical, validated catalog, adapted by
  `src/lib/modules.ts` for runtime use. It maps each of the 26 keys to the locale-stripped
  route prefixes it owns (public and admin), its
  nav dictionary keys, its soft `uses` (degrade-only, never a hard gate), and an optional
  `requiresBackend: 'supabase'` for Giving (Registration has none: free events run on D1, and D1 refuses a priced event). `moduleForPath` is the
  classifier — longest matching prefix wins, so `/serve/gifts` resolves to `gifts` even
  though `/serve` also matches.
- **Authoring-only exception:** `page-builder` owns only its `/admin/pages/builder` admin
  prefix — no public prefix. Off, that admin route 404s (the design tool is gone), but the
  public `/‹locale›/p/‹slug›` renderer is core code with no module check of its own, so a
  page a church already built and published with the tool keeps rendering unchanged. Every
  other module gates a whole surface, public and admin together; this one deliberately
  gates authoring only, never already-published content.
- **Enablement + cache:** new setup writes all 26 `module.<key>` rows explicitly. For legacy
  installs, an absent row remains on; only the exact string `'0'` disables. A shared
  `filterByBackend` helper then drops any
  module whose `requiresBackend` doesn't match the current database — so a Supabase-only
  module can never turn on for a D1 deployment even if its setting row says so.
  `getEnabledModules(db, backend)` applies both and caches per (backend, 60s); the middleware
  puts the result on `locals.modules` (a `Set<ModuleKey>`) and, on a DB read failure, falls
  back to "everything enabled" filtered through the same `filterByBackend` — so the fail-safe
  can never re-enable a backend-gated module either.
- **Public date windows:** a capability with `"schedulable": true` (today `pledges` and
  `missions`) can have `moduleWindow.<key>.start` / `.end` settings (YYYY-MM-DD, inclusive,
  church time zone; empty means unbounded). They live outside the `module.<key>` namespace that
  setup and doctor check, are written to the unscoped database by the Modules form, and are read
  through `getModuleWindows` (same 60s per-isolate cache). After the on/off and campus gates, the
  middleware sets `locals.publicModules` and 404s only the module's `publicPrefixes` when today is
  outside the window; the header and footer use `locals.publicModules` for links. A failed read
  leaves every window open.
- **Enforcement:** `src/middleware.ts` is the single choke point — after locale resolution
  and before route policy, a path owned by a disabled module rewrites to `/404` with a 404
  status. A DB failure fails open to all-enabled so a fresh install never 500s.
- **Surface reactions:** the header, footer, home page, admin dashboard, and settings all
  read `Astro.locals.modules` to hide links and sections; `src/lib/digest.ts` gates the
  serving reminder and digest crons on the `serve` module; `src/worker.ts` clears the module
  cache before each scheduled run so a warm isolate reads fresh state.
- **Admin panel:** `src/pages/admin/settings/index.astro` renders the grouped checkboxes and
  writes all 26 `module.<key>` rows explicitly (an unchecked box is written as `'0'`, not
  left partial), then calls `clearModuleCache()`.
- **Tests:** `test/modules.test.ts` (registry, cache, `moduleForPath`) and
  `test/moduleGating.test.ts` (middleware 404s + hidden surfaces); module-off e2e assertions
  live in `test/e2e/`.
