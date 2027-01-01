import { mailServiceCode } from './emailLogDetail';

/** An error for the Worker log: its code or class and its message, with every address left out. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const label = mailServiceCode(error) ?? error.name;
  return `${label} ${error.message.replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/gu, '[address]')}`;
}
