use std::path::Path;
use std::sync::Arc;

use ratio_common::secrets::{self, GatewaySecrets};
use ratio_common::{Registry, TicketSigner};

use crate::env;
use crate::invoke::Invoker;
use crate::installs::InstallCache;
use crate::limits::{Limiter, SeenStore, stores_from_env};

pub struct Inner {
    pub registry: Registry,
    pub signer: TicketSigner,
    pub secrets: GatewaySecrets,
    pub invoker: Arc<Invoker>,
    pub limiter: Limiter,
    pub seen_events: Arc<dyn SeenStore>,
    pub installs: InstallCache,
    pub http: reqwest::Client,
    pub platform_url: String,
    pub public_base: String,
    pub admin_redirect: String,
    pub dev_sessions: bool,
}

pub type AppState = Arc<Inner>;

pub async fn build(apps_dir: &Path, secrets_path: &Path) -> anyhow::Result<AppState> {
    let secrets: GatewaySecrets = secrets::load(secrets_path)?;
    let (rate, seen) = stores_from_env().await?;
    let install_ttl = std::time::Duration::from_secs(env("INSTALL_CACHE_SECS", "30").parse()?);
    Ok(Arc::new(Inner {
        registry: Registry::load_dir(apps_dir)?,
        signer: TicketSigner::from_seed_b64(&secrets.ticket_signing_seed)?,
        invoker: Arc::new(Invoker::from_env().await?),
        limiter: Limiter::new(rate),
        seen_events: seen,
        installs: InstallCache::new(install_ttl, install_ttl.min(std::time::Duration::from_secs(10))),
        http: reqwest::Client::builder().timeout(std::time::Duration::from_secs(15)).build()?,
        platform_url: env("PLATFORM_URL", "http://127.0.0.1:4100").trim_end_matches('/').to_owned(),
        public_base: env("PUBLIC_BASE_URL", "http://127.0.0.1:4000").trim_end_matches('/').to_owned(),
        admin_redirect: env("ADMIN_REDIRECT_URL", ""),
                dev_sessions: env("DEV_SESSION_TOKENS", "false") == "true",
        secrets,
    }))
}
