use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayApp {
    pub client_secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewaySecrets {
    pub ticket_signing_seed: String,
    pub session_key: String,
    pub internal_key: String,
    pub apps: BTreeMap<String, GatewayApp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformApp {
    pub client_id: String,
    pub client_secret: String,
    pub db_password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformSecrets {
    pub ticket_public_key: String,
    pub internal_key: String,
    pub token_key: String,
    pub platform_db_url: String,
    pub apps: BTreeMap<String, PlatformApp>,
}

pub fn load<T: for<'de> Deserialize<'de>>(path: &Path) -> anyhow::Result<T> {
    let raw = std::fs::read(path).map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
    Ok(serde_json::from_slice(&raw)?)
}
