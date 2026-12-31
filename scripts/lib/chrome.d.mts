import type { ChildProcess } from 'node:child_process';

export function resolveChrome(): string;
export function launchChrome(): Promise<{ proc: ChildProcess; userDataDir: string; wsUrl: string }>;
export function connect(wsUrl: string): Promise<{
  ws: WebSocket;
  send(method: string, params?: object, sessionId?: string): Promise<any>;
  onceEvent(method: string, sessionId: string | undefined, timeoutMs: number, predicate?: (params: any) => boolean): Promise<any>;
}>;
