/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_SLUG: string;
  readonly VITE_APP_NAME: string;
  readonly VITE_GATEWAY_URL?: string;
  readonly VITE_DASHBOARD_ORIGINS?: string;
}
