use std::time::{Duration, Instant};

use dashmap::DashMap;
use serde_json::Value;

pub struct InstallCache {
    entries: DashMap<String, (bool, Instant)>,
    yes_ttl: Duration,
    no_ttl: Duration,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Lookup {
    Installed,
    NotInstalled,
    Unknown,
}

const MAX_ENTRIES: usize = 50_000;

impl InstallCache {
    pub fn new(yes_ttl: Duration, no_ttl: Duration) -> Self {
        Self { entries: DashMap::new(), yes_ttl, no_ttl }
    }

    fn key(app: &str, mid: &str) -> String {
        format!("{app}|{mid}")
    }

    pub fn cached(&self, app: &str, mid: &str) -> Option<bool> {
        let e = self.entries.get(&Self::key(app, mid))?;
        let (installed, at) = *e;
        let ttl = if installed { self.yes_ttl } else { self.no_ttl };
        (at.elapsed() < ttl).then_some(installed)
    }

    pub fn store(&self, app: &str, mid: &str, installed: bool) {
        if self.entries.len() >= MAX_ENTRIES {
            let (yes, no) = (self.yes_ttl, self.no_ttl);
            self.entries.retain(|_, (i, at)| at.elapsed() < if *i { yes } else { no });
        }
        self.entries.insert(Self::key(app, mid), (installed, Instant::now()));
    }

    pub async fn check(&self, http: &reqwest::Client, platform_url: &str, internal_key: &str, app: &str, mid: &str) -> Lookup {
        if let Some(hit) = self.cached(app, mid) {
            return if hit { Lookup::Installed } else { Lookup::NotInstalled };
        }
        let res = http
            .get(format!("{platform_url}/internal/installs/{app}/{mid}"))
            .header("x-internal-key", internal_key)
            .timeout(Duration::from_secs(3))
            .send()
            .await;
        let installed = match res {
            Ok(r) if r.status().is_success() => r.json::<Value>().await.ok().and_then(|v| v["installed"].as_bool()),
            Ok(r) => {
                tracing::warn!(%app, status = %r.status(), "install check failed");
                None
            }
            Err(e) => {
                tracing::warn!(%app, error = %e, "install check unreachable");
                None
            }
        };
        match installed {
            Some(i) => {
                self.store(app, mid, i);
                if i { Lookup::Installed } else { Lookup::NotInstalled }
            }
            None => Lookup::Unknown,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caches_both_answers_with_their_own_ttl() {
        let c = InstallCache::new(Duration::from_secs(60), Duration::from_millis(0));
        assert_eq!(c.cached("a", "m"), None);
        c.store("a", "m", true);
        assert_eq!(c.cached("a", "m"), Some(true));
        assert_eq!(c.cached("a", "other"), None);
        assert_eq!(c.cached("b", "m"), None);
        c.store("a", "n", false);
        assert_eq!(c.cached("a", "n"), None, "negative answers expire on their own ttl");
    }

    #[tokio::test]
    async fn unreachable_platform_is_unknown_and_not_cached() {
        let c = InstallCache::new(Duration::from_secs(60), Duration::from_secs(60));
        let http = reqwest::Client::new();
        assert_eq!(c.check(&http, "http://127.0.0.1:1", "k", "a", "m").await, Lookup::Unknown);
        assert_eq!(c.cached("a", "m"), None);
    }
}
