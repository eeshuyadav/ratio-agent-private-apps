use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use dashmap::DashMap;
use ratio_common::secrets::{self, PlatformSecrets};
use ratio_common::{Manifest, Registry, TicketVerifier};
use sqlx::Executor;
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions};

use crate::crypto::TokenCipher;
use crate::env;
use crate::error::{ApiError, ApiResult};

pub struct Inner {
    pub registry: Registry,
    pub verifier: TicketVerifier,
    pub secrets: PlatformSecrets,
    pub cipher: TokenCipher,
    pub platform_db: MySqlPool,
    pub app_pools: DashMap<String, MySqlPool>,
    pub db_host: String,
    pub db_port: u16,
    pub storage_dir: PathBuf,
    pub ratio_base: String,
    pub gateway_url: String,
    pub fetch_allow_http: bool,
    pub http: reqwest::Client,
}

pub type AppState = Arc<Inner>;

pub trait Load {
    async fn load(apps_dir: &Path, secrets_path: &Path) -> anyhow::Result<AppState>;
}

impl Load for AppState {
    async fn load(apps_dir: &Path, secrets_path: &Path) -> anyhow::Result<AppState> {
        let registry = Registry::load_dir(apps_dir)?;
        let secrets: PlatformSecrets = secrets::load(secrets_path)?;
        let verifier = TicketVerifier::from_public_b64(&secrets.ticket_public_key)?;
        let cipher = TokenCipher::from_b64(&secrets.token_key)?;
        let platform_db = MySqlPoolOptions::new()
            .max_connections(10)
            .acquire_timeout(Duration::from_secs(3))
            .connect_lazy(&secrets.platform_db_url)?;
        Ok(Arc::new(Inner {
            registry,
            verifier,
            cipher,
            platform_db,
            app_pools: DashMap::new(),
            db_host: env("DB_HOST", "127.0.0.1"),
            db_port: env("DB_PORT", "3306").parse()?,
            storage_dir: PathBuf::from(env("STORAGE_DIR", ".local/storage")),
            ratio_base: env("RATIO_API_BASE_URL", "").trim_end_matches('/').to_owned(),
            gateway_url: env("GATEWAY_INTERNAL_URL", "http://127.0.0.1:4000").trim_end_matches('/').to_owned(),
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

    pub async fn app_pool(&self, app: &str) -> ApiResult<MySqlPool> {
        if let Some(p) = self.app_pools.get(app) {
            return Ok(p.clone());
        }
        let manifest = self.manifest(app)?;
        let creds = self
            .secrets
            .apps
            .get(app)
            .ok_or_else(|| ApiError::Unavailable(format!("no database credentials for {app}")))?;
        let schema = manifest.schema();
        let opts = MySqlConnectOptions::new()
            .host(&self.db_host)
            .port(self.db_port)
            .username(&schema)
            .password(&creds.db_password)
            .database(&schema);
        let pool = MySqlPoolOptions::new()
            .max_connections(5)
            .acquire_timeout(Duration::from_secs(2))
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute("SET SESSION max_execution_time = 2000").await?;
                    Ok(())
                })
            })
            .connect_lazy_with(opts);
        self.app_pools.insert(app.to_owned(), pool.clone());
        Ok(pool)
    }
}
