const KEY = `${import.meta.env.VITE_APP_SLUG}:session`;

let token: string | null = null;

export function getToken(): string | null {
  return token;
}

export function readSession(): string | null {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("session");
  if (fromUrl) {
    window.sessionStorage.setItem(KEY, fromUrl);
    url.searchParams.delete("session");
    window.history.replaceState({}, "", url.toString());
  }
  token = fromUrl ?? window.sessionStorage.getItem(KEY);
  return token;
}

export function listenForSession(onToken: (token: string) => void): () => void {
  const allowed = import.meta.env.VITE_DASHBOARD_ORIGIN ?? "";
  const handler = (ev: MessageEvent) => {
    if (allowed && ev.origin !== allowed) return;
    const data = ev.data as { type?: string; token?: unknown } | null;
    if (data?.type === "ratio:session" && typeof data.token === "string" && data.token) {
      window.sessionStorage.setItem(KEY, data.token);
      token = data.token;
      onToken(data.token);
    }
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}
