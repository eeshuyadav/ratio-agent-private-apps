use std::path::Path;
use std::sync::Arc;

use ratio_common::secrets::GatewaySecrets;
use ratio_common::{Registry, TicketSigner};

use crate::appcreds::CredCache;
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
    pub creds: CredCache,
    pub http: reqwest::Client,
    pub platform_url: String,
    pub public_base: String,
    pub admin_redirect: String,
    pub dev_sessions: bool,
}

pub type AppState = Arc<Inner>;

pub async fn build(apps_dir: &Path, secrets: GatewaySecrets, dev_sessions: bool) -> anyhow::Result<AppState> {
    let (rate, seen) = stores_from_env().await?;
    let install_ttl = std::time::Duration::from_secs(env("INSTALL_CACHE_SECS", "30").parse()?);
    Ok(Arc::new(Inner {
        registry: Registry::load_dir(apps_dir)?,
        signer: TicketSigner::from_seed_b64(&secrets.ticket_signing_seed)
            .map_err(|_| anyhow::anyhow!("{} is not a base64 32 byte seed", ratio_common::secrets::TICKET_SIGNING_SEED))?,
        invoker: Arc::new(Invoker::from_env().await?),
        limiter: Limiter::new(rate),
        seen_events: seen,
        installs: InstallCache::new(install_ttl, install_ttl.min(std::time::Duration::from_secs(10))),
        creds: CredCache::new(std::time::Duration::from_secs(env("APP_CREDS_CACHE_SECS", "60").parse()?)),
        http: reqwest::Client::builder().timeout(std::time::Duration::from_secs(15)).build()?,
        platform_url: env("PLATFORM_URL", "http://127.0.0.1:4100").trim_end_matches('/').to_owned(),
        public_base: env("PUBLIC_BASE_URL", "http://127.0.0.1:4000").trim_end_matches('/').to_owned(),
        admin_redirect: env("ADMIN_REDIRECT_URL", ""),
        dev_sessions,
        secrets,
    }))
}
