/** An error for the Worker log: its code or class and its message, with every address left out. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const { code } = error as { code?: unknown };
  const label = typeof code === 'string' && /^[A-Z0-9_]{1,64}$/u.test(code) ? code : error.name;
  return `${label} ${error.message.replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/gu, '[address]')}`;
}
