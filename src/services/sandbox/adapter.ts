export type RunResult = { code: number; out: string; err: string };

export interface SandboxHandle {
  id: string;
  run(cmd: string, opts?: { timeoutMs?: number; envs?: Record<string, string> }): Promise<RunResult>;
  runBackground(cmd: string, opts?: { envs?: Record<string, string> }): Promise<void>;
  write(path: string, data: string | Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  host(port: number): string;
  trafficToken?: string;
}

export type SandboxState = 'running' | 'paused' | 'gone';

export interface SandboxAdapter {
  name: string;
  create(meta: Record<string, string>): Promise<SandboxHandle>;
  connect(id: string): Promise<SandboxHandle>;
  pause(id: string): Promise<void>;
  kill(id: string): Promise<void>;
  state(id: string): Promise<SandboxState>;
}
