use std::path::Path;
use std::sync::Arc;

use dashmap::DashMap;
use ratio_common::secrets::{self, GatewaySecrets};
use ratio_common::{Registry, TicketSigner};

use crate::env;
use crate::invoke::Invoker;
use crate::limits::Limiter;

pub struct Inner {
    pub registry: Registry,
    pub signer: TicketSigner,
    pub secrets: GatewaySecrets,
    pub invoker: Arc<Invoker>,
    pub limiter: Limiter,
    pub seen_events: DashMap<String, u64>,
    pub http: reqwest::Client,
    pub platform_url: String,
    pub public_base: String,
    pub admin_redirect: String,
}

pub type AppState = Arc<Inner>;

pub async fn build(apps_dir: &Path, secrets_path: &Path) -> anyhow::Result<AppState> {
    let secrets: GatewaySecrets = secrets::load(secrets_path)?;
    Ok(Arc::new(Inner {
        registry: Registry::load_dir(apps_dir)?,
        signer: TicketSigner::from_seed_b64(&secrets.ticket_signing_seed)?,
        invoker: Arc::new(Invoker::from_env().await?),
        limiter: Limiter::new(),
        seen_events: DashMap::new(),
        http: reqwest::Client::builder().timeout(std::time::Duration::from_secs(15)).build()?,
        platform_url: env("PLATFORM_URL", "http://127.0.0.1:4100").trim_end_matches('/').to_owned(),
        public_base: env("PUBLIC_BASE_URL", "http://127.0.0.1:4000").trim_end_matches('/').to_owned(),
        admin_redirect: env("ADMIN_REDIRECT_URL", ""),
        secrets,
    }))
}
