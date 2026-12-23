use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ratio_common::secrets::PlatformSecrets;
use ratio_common::{Manifest, Registry, TicketVerifier};

use crate::crypto::TokenCipher;
use crate::env;
use crate::error::{ApiError, ApiResult};
use crate::ratelimit::RateLimiter;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quota {
    pub items: u64,
    pub bytes: u64,
}

#[derive(Debug, Clone)]
pub struct QuotaConfig {
    pub default: Quota,
    pub overrides: BTreeMap<String, Quota>,
}

impl QuotaConfig {
    pub fn parse(items: &str, bytes: &str, overrides: &str) -> anyhow::Result<Self> {
        let default = Quota { items: items.trim().parse()?, bytes: bytes.trim().parse()? };
        let mut map = BTreeMap::new();
        for entry in overrides.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let (app, rest) = entry.split_once('=').ok_or_else(|| anyhow::anyhow!("quota override {entry} must be app=items:bytes"))?;
            let (i, b) = rest.split_once(':').ok_or_else(|| anyhow::anyhow!("quota override {entry} must be app=items:bytes"))?;
            map.insert(app.to_owned(), Quota { items: i.parse()?, bytes: b.parse()? });
        }
        Ok(Self { default, overrides: map })
    }

    pub fn for_app(&self, app: &str) -> Quota {
        self.overrides.get(app).copied().unwrap_or(self.default)
    }
}

pub struct Inner {
    pub registry: Registry,
    pub verifier: TicketVerifier,
    pub secrets: PlatformSecrets,
    pub cipher: TokenCipher,
    pub dynamo: aws_sdk_dynamodb::Client,
    pub limiter: RateLimiter,
    pub quota: QuotaConfig,
    pub storage_dir: PathBuf,
    pub ratio_base: String,
    pub gateway_url: String,
    pub public_gateway_url: String,
    pub fetch_allow_http: bool,
    pub http: reqwest::Client,
}

pub type AppState = Arc<Inner>;

pub trait Load {
    async fn load(apps_dir: &Path, secrets: PlatformSecrets) -> anyhow::Result<AppState>;
}

impl Load for AppState {
    async fn load(apps_dir: &Path, secrets: PlatformSecrets) -> anyhow::Result<AppState> {
        let registry = Registry::load_dir(apps_dir)?;
        let verifier = TicketVerifier::from_public_b64(&secrets.ticket_public_key)
            .map_err(|_| anyhow::anyhow!("{} is not a base64 32 byte Ed25519 public key", ratio_common::secrets::TICKET_PUBLIC_KEY))?;
        let cipher = TokenCipher::from_b64(&secrets.token_key)
            .map_err(|_| anyhow::anyhow!("{} is not a base64 32 byte key", ratio_common::secrets::TOKEN_KEY))?;
        Ok(Arc::new(Inner {
            registry,
            verifier,
            cipher,
            dynamo: crate::dynamo::client().await,
            limiter: RateLimiter::new(env("DB_READ_RPS", "50").parse()?, env("DB_WRITE_RPS", "25").parse()?),
            quota: QuotaConfig::parse(&env("DB_QUOTA_ITEMS", "1000000"), &env("DB_QUOTA_BYTES", "1073741824"), &env("DB_QUOTA_OVERRIDES", ""))?,
            storage_dir: PathBuf::from(env("STORAGE_DIR", ".local/storage")),
            ratio_base: env("RATIO_API_BASE_URL", "").trim_end_matches('/').to_owned(),
            gateway_url: env("GATEWAY_INTERNAL_URL", "http://127.0.0.1:4000").trim_end_matches('/').to_owned(),
            public_gateway_url: env("PUBLIC_GATEWAY_URL", "").trim_end_matches('/').to_owned(),
            fetch_allow_http: env("FETCH_ALLOW_HTTP", "false") == "true",
            http: reqwest::Client::builder().timeout(Duration::from_secs(10)).build()?,
            secrets,
        }))
    }
}

impl Inner {
    pub fn manifest(&self, app: &str) -> ApiResult<&Manifest> {
        self.registry.get(app).ok_or_else(|| ApiError::Forbidden(format!("unknown app {app}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_overrides() {
        let q = QuotaConfig::parse("100", "1000", "evil-loop=5:2000, other=1:1").unwrap();
        assert_eq!(q.for_app("promobar"), Quota { items: 100, bytes: 1000 });
        assert_eq!(q.for_app("evil-loop"), Quota { items: 5, bytes: 2000 });
        assert!(QuotaConfig::parse("1", "1", "bad").is_err());
    }
}
