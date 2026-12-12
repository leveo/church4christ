import type { APIRoute } from 'astro';
import { todayInTz } from '../../../lib/dates';
import { buildCanonicalExportParts } from '../../../lib/peopleExport';
import { loadCanonicalPeopleExport } from '../../../lib/peopleExportDb';
import { handlePeopleExportArchive, peopleExportJson } from '../../../lib/peopleExportHttp';

export const prerender = false;

export const GET: APIRoute = async ({ request, locals }) => handlePeopleExportArchive({
  request,
  user: locals.user,
  modules: locals.modules,
  db: locals.db,
  backend: locals.dbBackend,
  today: todayInTz(),
}, {
  loadCanonical: loadCanonicalPeopleExport,
  buildCanonical: buildCanonicalExportParts,
});

export const ALL: APIRoute = async () => peopleExportJson(
  405,
  { ok: false, code: 'method_not_allowed' },
  { Allow: 'GET' },
);
