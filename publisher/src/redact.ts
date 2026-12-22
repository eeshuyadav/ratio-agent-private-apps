const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER = /(bearer\s+)[^\s"',;]+/gi;
const KV = /((?:client_?secret|secret|token|password|cookie|dev_token)["']?\s*[:=]\s*["']?)[^"',;&\s}]+/gi;

export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  }
  return out.replace(JWT, '[redacted-jwt]').replace(BEARER, '$1[redacted]').replace(KV, '$1[redacted]');
}
