import { describe, expect, test } from 'vitest';

import catalogJson from '../../../config/capabilities.json';
import {
  CAPABILITIES,
  CAPABILITY_CATALOG,
  CAPABILITY_KEYS,
} from '../../../src/lib/capabilityCatalog';
import { validateCapabilityCatalog } from '../../../scripts/lib/validate-capability-catalog.mjs';

const EXPECTED_KEYS = [
  'bulletins',
  'sermons',
  'prayer-sheets',
  'prayer-wall',
  'events',
  'serve',
  'gifts',
  'testimonies',
  'articles',
  'fellowships',
  'groups',
  'people',
  'children',
  'attendance',
  'newcomers',
  'activity-score',
  'page-builder',
  'portal',
  'giving',
  'registration',
  'learning',
  'planning',
  'event-logistics',
  'pledges',
  'missions',
  'announcements',
] as const;

const cloneCatalog = (): any => structuredClone(catalogJson);

function expectInvalid(mutator: (catalog: any) => void, message?: RegExp): void {
  const candidate = cloneCatalog();
  mutator(candidate);
  expect(() => validateCapabilityCatalog(candidate)).toThrow(message);
}

describe('canonical capability catalog', () => {
  test('exports the stable ordered capability inventory', () => {
    expect(CAPABILITY_KEYS).toEqual(EXPECTED_KEYS);
    expect(Object.keys(CAPABILITIES)).toEqual(EXPECTED_KEYS);
    expect(CAPABILITY_CATALOG).toBe(catalogJson);
  });

  test('defines the three exact presets', () => {
    expect(CAPABILITY_CATALOG.presets.website.modules).toEqual([
      'bulletins',
      'sermons',
      'prayer-sheets',
      'prayer-wall',
      'events',
      'articles',
      'fellowships',
      'page-builder',
    ]);
    expect(CAPABILITY_CATALOG.presets['website-community'].modules).toEqual(
      [...EXPECTED_KEYS.slice(0, 17), 'learning'],
    );
    // Service Planning (22), Event Logistics (23), Pledges (24), Missions (25) and Announcements (26) are in no preset; they are switched on separately.
    expect(CAPABILITY_CATALOG.presets['full-church'].modules).toEqual(EXPECTED_KEYS.slice(0, 21));
  });

  test('defines single-feature presets that bring People along', () => {
    expect(Object.keys(CAPABILITY_CATALOG.presets)).toEqual([
      'website', 'website-community', 'full-church', 'checkin', 'volunteer-scheduling', 'small-groups',
      'event-registration',
    ]);
    expect(CAPABILITY_CATALOG.presets.checkin.modules).toEqual(['people', 'children']);
    expect(CAPABILITY_CATALOG.presets['volunteer-scheduling'].modules).toEqual(['serve', 'gifts', 'people']);
    expect(CAPABILITY_CATALOG.presets['small-groups'].modules).toEqual(['fellowships', 'groups', 'people']);
    for (const key of ['checkin', 'volunteer-scheduling', 'small-groups', 'event-registration'] as const) {
      // Every module stays on the default D1 backend, so these install without a hosted account.
      for (const module of CAPABILITY_CATALOG.presets[key].modules) {
        expect(CAPABILITIES[module as keyof typeof CAPABILITIES].requiresBackend).toBeUndefined();
      }
    }
  });

  test('keeps Event Registration to the Registration module alone', () => {
    // Registration needs no People, Events, or Event Logistics module to sign people up,
    // run the back office, or check them in; Event Logistics stays a later opt-in.
    expect(CAPABILITY_CATALOG.presets['event-registration'].modules).toEqual(['registration']);
    expect(CAPABILITIES.registration.dependsOn).toEqual([]);
    expect(CAPABILITIES['event-logistics'].dependsOn).toEqual(['registration']);
  });

  test('registers Newcomers on both providers with People as a hard dependency', () => {
    expect(CAPABILITY_KEYS).toHaveLength(26);
    expect(CAPABILITY_CATALOG.presets.website.modules).toHaveLength(8);
    expect(CAPABILITY_CATALOG.presets['website-community'].modules).toHaveLength(18);
    expect(CAPABILITY_CATALOG.presets['full-church'].modules).toHaveLength(21);
    expect(CAPABILITIES.newcomers).toMatchObject({
      publicPrefixes: ['/new-here'],
      adminPrefixes: ['/admin/newcomers'],
      navKeys: ['nav.newHere'],
      dependsOn: ['people'],
      optionalServices: ['email'],
    });
    expect(CAPABILITIES.newcomers).not.toHaveProperty('requiresBackend');
  });

  test('keeps aggregate attendance admin-only, Children-optional, and independent from Serve', () => {
    expect(CAPABILITIES.attendance).toMatchObject({
      publicPrefixes: [],
      adminPrefixes: ['/admin/attendance'],
      uses: ['children'],
      dependsOn: [],
    });
    expect(CAPABILITIES.attendance).not.toHaveProperty('requiresBackend');
    expect(CAPABILITY_CATALOG.presets.website.modules).not.toContain('attendance');
    expect(CAPABILITY_CATALOG.presets['website-community'].modules).toContain('attendance');
    expect(CAPABILITY_CATALOG.presets['full-church'].modules).toContain('attendance');
  });

  test('makes Activity Score portable, People-dependent, and source-optional', () => {
    expect(CAPABILITIES['activity-score']).toMatchObject({
      publicPrefixes: [],
      adminPrefixes: ['/admin/activity-score'],
      uses: ['groups', 'serve', 'registration', 'learning'],
      dependsOn: ['people'],
    });
    expect(CAPABILITIES['activity-score']).not.toHaveProperty('requiresBackend');
    expect(CAPABILITY_CATALOG.presets.website.modules).not.toContain('activity-score');
    expect(CAPABILITY_CATALOG.presets['website-community'].modules).toContain('activity-score');
    expect(CAPABILITY_CATALOG.presets['full-church'].modules).toContain('activity-score');
  });

  test('requires Supabase only for giving (registration and portal run on D1)', () => {
    const supabaseOnly = CAPABILITY_KEYS.filter(
      (key) => CAPABILITIES[key].requiresBackend === 'supabase',
    );
    expect(supabaseOnly).toEqual(['giving']);
  });

  test('accepts intentional nested route ownership', () => {
    expect(validateCapabilityCatalog(cloneCatalog())).toEqual(catalogJson);
  });

  test('rejects exact duplicate route ownership', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.gifts.publicPrefixes = ['/serve'];
    }, /duplicate route prefix/i);
  });

  test('rejects exact duplicate route ownership across public and admin fields', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.articles.adminPrefixes = ['/sermons'];
    }, /\/sermons.*sermons\.publicPrefixes.*articles\.adminPrefixes/i);
  });
});

describe('capability catalog validation', () => {
  test.each(['unsafe`key', 'unsafe|key', 'unsafe\nkey', 'Unsafe_Key', '-unsafe'])(
    'rejects unsafe capability key %j even when references remain bijective',
    (unsafeKey) => {
      expectInvalid((catalog) => {
        const definition = catalog.capabilities.events;
        delete catalog.capabilities.events;
        catalog.capabilities[unsafeKey] = definition;
        catalog.order = catalog.order.map((key: string) =>
          key === 'events' ? unsafeKey : key,
        );
        for (const preset of Object.values(catalog.presets) as any[]) {
          preset.modules = preset.modules.map((key: string) =>
            key === 'events' ? unsafeKey : key,
          );
        }
      }, /capability key.*lowercase kebab-case/i);
    },
  );

  test.each(['unsafe`key', 'unsafe|key', 'unsafe\nkey'])(
    'rejects unsafe order key %j at the identifier and bijection boundary',
    (unsafeKey) => {
      expectInvalid((catalog) => {
        catalog.order[4] = unsafeKey;
      }, /order key.*lowercase kebab-case.*order must contain every capability key/is);
    },
  );

  test.each([
    ['services', 'blank', (c: any) => (c.services[0] = ' ')],
    ['services', 'numeric', (c: any) => (c.services[0] = 42)],
    ['groups', 'blank', (c: any) => {
      c.groups[0] = ' ';
      c.capabilities.bulletins.group = ' ';
    }],
    ['groups', 'numeric', (c: any) => {
      c.groups[0] = 42;
      c.capabilities.bulletins.group = 42;
    }],
  ])('rejects %s with a %s identifier', (field, _kind, mutate) => {
    expectInvalid(mutate, new RegExp(`${field}.*nonblank string`, 'i'));
  });

  test.each(['services', 'groups'])('rejects duplicate top-level %s', (field) => {
    expectInvalid((catalog) => {
      catalog[field].push(catalog[field][0]);
    }, new RegExp(`${field}.*duplicate`, 'i'));
  });

  test.each([
    ['requiredServices', ' '],
    ['optionalServices', 42],
  ])('rejects non-string provider %s entries even when declared', (field, value) => {
    expectInvalid((catalog) => {
      catalog.services.push(value);
      catalog.providers.d1[field] = [value];
    }, new RegExp(`provider d1\\.${field}.*nonblank string`, 'i'));
  });

  test('rejects a missing or blank provider label', () => {
    expectInvalid((catalog) => {
      delete catalog.providers.d1.label;
    }, /provider d1\.label.*required/i);
    expectInvalid((catalog) => {
      catalog.providers.supabase.label = ' ';
    }, /provider supabase\.label.*required/i);
  });

  test.each([
    'publicPrefixes',
    'adminPrefixes',
    'navKeys',
    'uses',
    'dependsOn',
    'requiredServices',
    'optionalServices',
    'seedProfiles',
    'readinessChecks',
  ])(
    'requires capability %s to be an array',
    (field) => {
      expectInvalid((catalog) => {
        catalog.capabilities.bulletins[field] = field === 'navKeys' ? 'nav.bulletin' : {};
      }, new RegExp(`bulletins\\.${field}.*array`, 'i'));
    },
  );

  test.each([
    ['providers', []],
    ['services', {}],
    ['groups', {}],
  ])('rejects malformed top-level %s shape', (field, value) => {
    expectInvalid((catalog) => {
      catalog[field] = value;
    }, new RegExp(`${field} must be an? (?:object|array)`, 'i'));
  });

  test.each([
    ['publicPrefixes', [42]],
    ['adminPrefixes', [' ']],
    ['navKeys', [42]],
    ['uses', [' ']],
    ['dependsOn', [42]],
    ['requiredServices', [' ']],
    ['optionalServices', [42]],
    ['seedProfiles', [' ']],
    ['readinessChecks', [{}]],
  ])('requires nonblank string elements in capability %s', (field, value) => {
    expectInvalid((catalog) => {
      catalog.capabilities.bulletins[field] = value;
    }, new RegExp(`bulletins\\.${field}.*nonblank string`, 'i'));
  });

  test.each([
    ['capability label', (c: any) => (c.capabilities.bulletins.labels.zh = ' ')],
    ['capability description', (c: any) => delete c.capabilities.sermons.descriptions.en],
    ['preset label', (c: any) => (c.presets.website.labels.en = '')],
    ['preset description', (c: any) => delete c.presets.website.descriptions.zh],
  ])('rejects missing bilingual %s', (_name, mutate) => {
    expectInvalid(mutate, /(?:label|description).*(?:en|zh)/i);
  });

  test('accepts optional supported-language copy and rejects unsupported or blank keys', () => {
    const ok = cloneCatalog();
    ok.capabilities.bulletins.labels.es = 'Boletines';
    ok.presets.website.descriptions.ja = 'ウェブサイト';
    expect(() => validateCapabilityCatalog(ok)).not.toThrow();
    expectInvalid((c: any) => (c.capabilities.bulletins.labels.xx = 'Nope'), /bulletins\.labels\.xx is not a supported language/);
    expectInvalid((c: any) => (c.capabilities.bulletins.labels.fr = ' '), /bulletins\.labels\.fr must be a nonblank string/);
  });

  test.each([
    ['unknown group', (c: any) => (c.capabilities.bulletins.group = 'mystery')],
    ['unknown provider', (c: any) => (c.capabilities.bulletins.requiresBackend = 'sqlite')],
    ['unknown required service', (c: any) => c.capabilities.bulletins.requiredServices.push('fax')],
    ['unknown optional service', (c: any) => c.capabilities.bulletins.optionalServices.push('fax')],
    ['unknown soft reference', (c: any) => c.capabilities.gifts.uses.push('missing')],
    ['unknown hard reference', (c: any) => c.capabilities.gifts.dependsOn.push('missing')],
    ['unknown preset reference', (c: any) => c.presets.website.modules.push('missing')],
  ])('rejects an %s', (_name, mutate) => {
    expectInvalid(mutate, /unknown/i);
  });

  test('rejects invalid routes', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.bulletins.publicPrefixes = ['bulletin'];
    }, /route.*slash|slash.*route/i);
  });

  test('rejects duplicate order entries', () => {
    expectInvalid((catalog) => {
      catalog.order[1] = catalog.order[0];
    }, /order.*duplicate/i);
  });

  test('rejects order/key mismatch', () => {
    expectInvalid((catalog) => {
      catalog.order.pop();
    }, /order.*key|key.*order/i);
  });

  test('rejects duplicate numeric orders', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.sermons.order = catalog.capabilities.bulletins.order;
    }, /numeric order.*duplicate/i);
  });

  test('rejects numeric order mismatch with the order array', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.bulletins.order = 16;
    }, /numeric order.*position|position.*numeric order/i);
  });

  test('rejects duplicate preset references', () => {
    expectInvalid((catalog) => {
      catalog.presets.website.modules.push('bulletins');
    }, /preset.*duplicate/i);
  });

  test('rejects hard dependency cycles', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.bulletins.dependsOn = ['sermons'];
      catalog.capabilities.sermons.dependsOn = ['bulletins'];
    }, /dependency cycle/i);
  });

  test('reports a hard dependency cycle from the repeated key', () => {
    expectInvalid((catalog) => {
      catalog.capabilities.bulletins.dependsOn = ['sermons'];
      catalog.capabilities.sermons.dependsOn = ['prayer-sheets'];
      catalog.capabilities['prayer-sheets'].dependsOn = ['sermons'];
    }, /hard dependency cycle: sermons -> prayer-sheets -> sermons/i);
  });
});
