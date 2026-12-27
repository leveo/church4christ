import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { contentDispositionAttachment } from '../../../../../../lib/groupFiles';
import { accessOf, getDetail } from '../../../../../../lib/expenseDb';
import { expenseDatabase, isExpenseFinance } from '../../../../../../lib/expenseSettings';
import { idOf } from '../../../../../../lib/expenseUi';

export const prerender = false;

const missing = () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });

// Receipts are read here and nowhere else: the public /media route does not serve expense-files/. The requester, the
// people asked to approve, and finance may open them; internal files stay hidden from the requester. The type is one of
// four that saveExpenseFiles() recognised by content, so it is safe to show in the browser.
export const GET: APIRoute = async ({ params, locals }) => {
  const user = locals.user;
  const id = idOf(params.id);
  const fileId = idOf(params.file);
  if (!user || !id || !fileId) return missing();
  const detail = await getDetail(expenseDatabase(locals), id);
  const access = detail && accessOf(detail, user.id, isExpenseFinance(user));
  const file = detail?.files.find((f) => f.id === fileId);
  if (!access || !file || (file.internal === 1 && access === 'requester')) return missing();
  const object = await (env as unknown as { MEDIA: R2Bucket }).MEDIA.get(file.r2_key);
  if (!object) return missing();
  return new Response(object.body, {
    headers: {
      'content-type': file.content_type,
      'content-disposition': contentDispositionAttachment(file.file_name).replace(/^attachment/, 'inline'),
      'cache-control': 'no-store, private',
      'x-content-type-options': 'nosniff',
    },
  });
};
