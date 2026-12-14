use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Auth {
    Admin,
    Public,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Route {
    pub auth: Auth,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cron {
    pub schedule: String,
    pub handler: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Limits {
    pub concurrency: u32,
    pub rps: u32,
    pub timeout_ms: u64,
    pub memory_mb: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self { concurrency: 10, rps: 20, timeout_ms: 10_000, memory_mb: 256 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub tables: Vec<String>,
    #[serde(default)]
    pub routes: BTreeMap<String, Route>,
    #[serde(default)]
    pub webhooks: BTreeMap<String, String>,
    #[serde(default)]
    pub jobs: BTreeMap<String, String>,
    #[serde(default)]
    pub cron: BTreeMap<String, Cron>,
    #[serde(default)]
    pub fetch: Vec<String>,
    #[serde(default)]
    pub on_install: Option<String>,
    #[serde(default)]
    pub limits: Limits,
}

pub fn valid_slug(s: &str) -> bool {
    let b = s.as_bytes();
    (2..=31).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

pub fn valid_ident(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=40).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

pub fn valid_mid(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric())
}

pub fn valid_handler(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=64).contains(&b.len()) && b[0].is_ascii_alphabetic() && b.iter().all(|c| c.is_ascii_alphanumeric())
}

impl Manifest {
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(valid_slug(&self.slug), "invalid slug {}", self.slug);
        for t in &self.tables {
            anyhow::ensure!(valid_ident(t), "invalid table name {t}");
        }
        let handlers = self
            .routes
            .keys()
            .chain(self.webhooks.values())
            .chain(self.jobs.values())
            .chain(self.cron.values().map(|c| &c.handler))
            .chain(self.on_install.iter());
        for h in handlers {
            anyhow::ensure!(valid_handler(h), "invalid handler name {h}");
        }
        for host in &self.fetch {
            anyhow::ensure!(
                !host.is_empty() && host.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-'),
                "invalid fetch host {host}"
            );
        }
        anyhow::ensure!(self.limits.timeout_ms <= 60_000, "timeout above 60 s");
        anyhow::ensure!(self.limits.concurrency >= 1, "concurrency must be at least 1");
        Ok(())
    }

    pub fn schema(&self) -> String {
        format!("app_{}", self.slug.replace('-', "_"))
    }
}

#[derive(Debug, Clone, Default)]
pub struct Registry {
    apps: BTreeMap<String, Manifest>,
}

impl Registry {
    pub fn load_dir(dir: &Path) -> anyhow::Result<Self> {
        let mut apps = BTreeMap::new();
        for entry in std::fs::read_dir(dir)? {
            let path = entry?.path().join("manifest.json");
            if !path.is_file() {
                continue;
            }
            let manifest: Manifest = serde_json::from_slice(&std::fs::read(&path)?)
                .map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
            manifest.validate().map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
            apps.insert(manifest.slug.clone(), manifest);
        }
        Ok(Self { apps })
    }

    pub fn from_manifests(list: Vec<Manifest>) -> Self {
        Self { apps: list.into_iter().map(|m| (m.slug.clone(), m)).collect() }
    }

    pub fn get(&self, slug: &str) -> Option<&Manifest> {
        self.apps.get(slug)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Manifest> {
        self.apps.values()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idents() {
        assert!(valid_ident("promo_settings"));
        assert!(!valid_ident("promo`; drop"));
        assert!(!valid_ident("Promo"));
        assert!(valid_slug("evil-loop"));
        assert!(!valid_slug("../x"));
        assert!(valid_handler("saveSettings"));
        assert!(!valid_handler("__proto__"));
    }

    #[test]
    fn limits_are_camel_case() {
        let m: Manifest = serde_json::from_str(r#"{"slug":"ab","name":"x","limits":{"timeoutMs":2000,"memoryMb":64}}"#).unwrap();
        assert_eq!((m.limits.timeout_ms, m.limits.memory_mb, m.limits.rps), (2000, 64, 20));
    }

    #[test]
    fn schema_name() {
        let m: Manifest = serde_json::from_str(r#"{"slug":"evil-loop","name":"x"}"#).unwrap();
        assert_eq!(m.schema(), "app_evil_loop");
    }
}
