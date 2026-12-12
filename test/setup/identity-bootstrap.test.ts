import { vi } from 'vitest';
import { defineIdentityBootstrapCase } from './identityBootstrapCases';

vi.mock('../../src/lib/identityRecoveryOutbox', () => ({
  prepareIdentityRecoveryNotification: () => { throw new Error('unexpected recovery notification'); },
}));

defineIdentityBootstrapCase(false);
