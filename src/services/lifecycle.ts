import { cfg } from '../config.ts';
import { addEvent, listProjects } from '../db.ts';
import { deleteSandbox, pauseProject } from './runner.ts';

let busy = false;

export async function lifecycleTick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const now = Date.now();
    for (const p of listProjects()) {
      if (p.activity !== 'idle') continue;
      if (p.sandbox_state === 'running' && now - p.last_activity_at > cfg.idlePauseMinutes * 60_000) {
        await pauseProject(p.id).catch((e) => addEvent(p.id, 'auto-pause-failed', (e as Error).message));
        addEvent(p.id, 'auto-pause', `idle ${Math.round((now - p.last_activity_at) / 60_000)} min`);
      } else if (p.sandbox_state === 'paused' && p.paused_at && now - p.paused_at > cfg.pausedDeleteHours * 3_600_000) {
        await deleteSandbox(p.id).catch((e) => addEvent(p.id, 'auto-delete-failed', (e as Error).message));
        addEvent(p.id, 'auto-delete', `paused ${Math.round((now - p.paused_at) / 3_600_000)} h`);
      }
    }
  } finally {
    busy = false;
  }
}

export function startLifecycle(): NodeJS.Timeout {
  return setInterval(() => void lifecycleTick(), 60_000);
}
