// Script requests of staff pages. pageCampus.ts explains the check; forms get the value
// from the middleware, scripts send it with staffFetch.

/** Name of the query parameter and of the <meta> that hold the page's campus. */
export const PAGE_CAMPUS = 'page_campus';

/** `fetch` for a change made by a staff page. Shows the reason when the campus is no longer selected. */
export async function staffFetch(target: string, init: RequestInit): Promise<Response> {
  const url = new URL(target, window.location.href);
  const campus = document.querySelector<HTMLMetaElement>(`meta[name="${PAGE_CAMPUS}"]`)?.content;
  if (campus) url.searchParams.set(PAGE_CAMPUS, campus);
  const response = await fetch(url, init);
  if (response.status === 409) {
    const body = await response.clone().json().catch(() => null) as { code?: string; error?: string } | null;
    if (body?.code === 'campus_changed' && body.error) showNotice(body.error);
  }
  return response;
}

/** The page and everything typed in it stay as they are. */
function showNotice(message: string): void {
  document.querySelector('[data-page-campus-notice]')?.remove();
  const notice = document.createElement('div');
  notice.dataset.pageCampusNotice = '';
  notice.setAttribute('role', 'alert');
  notice.className = 'fixed inset-x-4 top-4 z-50 mx-auto max-w-2xl rounded-lg border border-danger bg-danger-soft px-4 py-3 text-danger shadow-lg';
  notice.textContent = message;
  document.body.appendChild(notice);
}
