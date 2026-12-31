// Script requests of staff pages. pageCampus.ts explains the check; forms get the value
// from the middleware, scripts send it with staffFetch.

/** Name of the query parameter and of the <meta> that hold the page's campus. */
export const PAGE_CAMPUS = 'page_campus';

/** `fetch` for a change made by a staff page. Shows the reason when the campus is no longer selected. */
export async function staffFetch(target: string, init: RequestInit): Promise<Response> {
  const url = new URL(target, window.location.href);
  const campus = document.querySelector<HTMLMetaElement>(`meta[name="${PAGE_CAMPUS}"]`)?.content;
  if (campus) url.searchParams.set(PAGE_CAMPUS, campus);
  removeNotice();
  // Ask for an answer a script can read: not every browser says that a script is waiting.
  const headers = new Headers(init.headers);
  if (!headers.has('accept')) headers.set('accept', 'application/json');
  const response = await fetch(url, { ...init, headers });
  if (response.status === 409) {
    const body = await response.clone().json().catch(() => null) as { code?: string; error?: string } | null;
    if (body?.code === 'campus_changed' && body.error) showNotice(body.error);
  }
  return response;
}

function removeNotice(): void {
  document.querySelector('[data-page-campus-notice]')?.remove();
}

/**
 * The page and everything typed in it stay as they are. The notice follows the bottom of the
 * window, away from the campus switch, and has its own place at the end of the page.
 */
function showNotice(message: string): void {
  removeNotice();
  const notice = document.createElement('div');
  notice.dataset.pageCampusNotice = '';
  notice.setAttribute('role', 'alert');
  notice.className = 'sticky bottom-4 z-50 mx-4 mb-4 max-w-2xl sm:mx-auto rounded-lg border border-danger bg-danger-soft px-4 py-3 text-danger shadow-lg';
  notice.textContent = message;
  (document.querySelector('main') ?? document.body).appendChild(notice);
}
