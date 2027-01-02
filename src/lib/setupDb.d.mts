import type { AppDb, AppStatement } from './appDb';
import type { ModuleKey } from './modules';

export function moduleSettingsStatement(
  db: AppDb,
  moduleKeys: readonly ModuleKey[],
  selectedModules: readonly ModuleKey[],
): AppStatement;

export function initializeModuleSettings(
  db: AppDb,
  moduleKeys: readonly ModuleKey[],
  selectedModules: readonly ModuleKey[],
): Promise<void>;

export function isBootstrapAdminReady(db: AppDb, email: string): Promise<boolean>;

export type BootstrapStatus =
  | 'created'
  | 'already-admin'
  | 'promotion-required'
  | 'sign-in-required'
  | 'promoted'
  | 'inactive'
  | 'reactivation-required';

export function bootstrapFirstAdmin(
  db: AppDb,
  input: {
    email: string;
    displayName: string;
    locale: string;
    promoteExisting?: boolean;
  },
): Promise<{ status: BootstrapStatus; email: string }>;
