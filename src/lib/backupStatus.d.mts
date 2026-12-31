import type { AppDb, AppStatement } from './appDb';

export const BACKUP_SUCCESS_KEY: 'backup.last_success';
export const BACKUP_FAILURE_KEY: 'backup.last_failure';
export const BACKUP_STALE_AFTER_MS: number;

export type BackupFailureReason = 'token' | 'database' | 'request' | 'export' | 'timeout' | 'copy';
export const BACKUP_FAILURE_REASONS: readonly BackupFailureReason[];

export interface BackupSuccess { at: Date; key: string; size: number | null; review?: { affected: number; examples: string[] }; manifest?: 'matched' | 'unconfirmed' }
export interface BackupFailure { at: Date; reason: BackupFailureReason; status: number | null }
export type BackupStatus =
  | { state: 'failed'; success: BackupSuccess | null; failure: BackupFailure }
  | { state: 'never'; success: null; failure: null }
  | { state: 'ok' | 'stale'; success: BackupSuccess; failure: null };

export function backupStatusQuery(db: AppDb): AppStatement;
export function readBackupStatus(db: AppDb, now?: Date, query?: Pick<AppStatement, 'all'>): Promise<BackupStatus>;
