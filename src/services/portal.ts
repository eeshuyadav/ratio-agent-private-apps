import { randomBytes } from 'node:crypto';
import { cfg } from '../config.ts';
import { type Project, updateProject } from '../db.ts';
import { putSecret } from './credentials.ts';

export async function registerApp(project: Project, callbackUrl: string | null): Promise<{ registered: boolean }> {
  if (!cfg.developerToken) {
    putSecret(project.id, 'client_id', `local-${project.id}`);
    putSecret(project.id, 'client_secret', randomBytes(20).toString('hex'));
    updateProject(project.id, { app_registered: 0 });
    return { registered: false };
  }
  const body = {
    name: project.name,
    description: `Built with the Ratio app builder for ${project.merchant_id ?? 'a merchant'}.`,
    categoryIds: [process.env.RATIO_APP_CATEGORY ?? 'analytics'],
    appKind: 'embedded',
    appType: project.merchant_id ? 'private' : 'public',
    ...(project.merchant_id ? { merchantIds: [project.merchant_id] } : {}),
    ...(callbackUrl ? { redirectUri: callbackUrl } : {}),
  };
  const res = await fetch(`${cfg.developerApiBase}/applications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.developerToken}` },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as { data?: { id?: string; clientId?: string; clientSecret?: string }; message?: string } | null;
  if (!res.ok || !json?.data?.clientId || !json.data.clientSecret) {
    throw new Error(`portal create app failed: ${res.status} ${json?.message ?? ''}`);
  }
  putSecret(project.id, 'client_id', json.data.clientId);
  putSecret(project.id, 'client_secret', json.data.clientSecret);
  updateProject(project.id, { app_id: json.data.id ?? null, app_registered: 1 });
  return { registered: true };
}

export async function updateRedirect(project: Project, callbackUrl: string): Promise<void> {
  if (!cfg.developerToken || !project.app_id) return;
  const res = await fetch(`${cfg.developerApiBase}/applications/${project.app_id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.developerToken}` },
    body: JSON.stringify({ redirectUri: callbackUrl }),
  });
  if (!res.ok) throw new Error(`portal update failed: ${res.status}`);
}
