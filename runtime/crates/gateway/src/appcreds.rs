use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use serde::Deserialize;

#[derive(Clone, PartialEq, Eq, Deserialize)]
pub struct AppCreds {
    pub client_id: String,
    pub client_secret: String,
}

impl std::fmt::Debug for AppCreds {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppCreds").field("client_id", &self.client_id).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredLookup {
    Found(Arc<AppCreds>),
    Missing,
    Unavailable,
}

pub struct CredCache {
    entries: DashMap<String, (Arc<AppCreds>, Instant)>,
    ttl: Duration,
    min_refetch: Duration,
}

impl CredCache {
    pub fn new(ttl: Duration) -> Self {
        Self { entries: DashMap::new(), ttl, min_refetch: Duration::from_secs(5).min(ttl) }
    }

    fn fresh(&self, app: &str) -> Option<Arc<AppCreds>> {
        let e = self.entries.get(app)?;
        (e.1.elapsed() < self.ttl).then(|| e.0.clone())
    }

    pub async fn get(&self, http: &reqwest::Client, platform_url: &str, internal_key: &str, app: &str) -> CredLookup {
        match self.fresh(app) {
            Some(c) => CredLookup::Found(c),
            None => self.fetch(http, platform_url, internal_key, app).await,
        }
    }

    pub async fn refetch_if_stale(&self, http: &reqwest::Client, platform_url: &str, internal_key: &str, app: &str) -> Option<Arc<AppCreds>> {
        let age = self.entries.get(app).map(|e| e.1.elapsed())?;
        if age < self.min_refetch {
            return None;
        }
        match self.fetch(http, platform_url, internal_key, app).await {
            CredLookup::Found(c) => Some(c),
            _ => None,
        }
    }

    async fn fetch(&self, http: &reqwest::Client, platform_url: &str, internal_key: &str, app: &str) -> CredLookup {
        let res = http
            .get(format!("{platform_url}/internal/apps/{app}/credentials"))
            .header("x-internal-key", internal_key)
            .timeout(Duration::from_secs(3))
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => match r.json::<AppCreds>().await {
                Ok(c) if !c.client_id.is_empty() && !c.client_secret.is_empty() => {
                    let c = Arc::new(c);
                    self.entries.insert(app.to_owned(), (c.clone(), Instant::now()));
                    CredLookup::Found(c)
                }
                _ => {
                    tracing::warn!(%app, "app credentials answer was malformed");
                    CredLookup::Unavailable
                }
            },
            Ok(r) if r.status() == reqwest::StatusCode::NOT_FOUND => {
                self.entries.remove(app);
                CredLookup::Missing
            }
            Ok(r) => {
                tracing::warn!(%app, status = %r.status(), "app credentials lookup failed");
                CredLookup::Unavailable
            }
            Err(e) => {
                tracing::warn!(%app, error = %e, "app credentials lookup unreachable");
                CredLookup::Unavailable
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    use super::*;
    use crate::session;

    struct Fake {
        hits: AtomicUsize,
        secret: std::sync::Mutex<String>,
    }

    async fn creds(State(f): State<Arc<Fake>>, Path(app): Path<String>, h: HeaderMap) -> axum::response::Response {
        f.hits.fetch_add(1, Ordering::SeqCst);
        if h.get("x-internal-key").and_then(|v| v.to_str().ok()) != Some("ik") {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        if app != "promobar" {
            return (StatusCode::NOT_FOUND, axum::Json(serde_json::json!({ "error": "not_found" }))).into_response();
        }
        let secret = f.secret.lock().unwrap().clone();
        axum::Json(serde_json::json!({ "client_id": "cid-promobar", "client_secret": secret })).into_response()
    }

    async fn fake_platform(f: Arc<Fake>) -> String {
        let app = axum::Router::new().route("/internal/apps/{app}/credentials", get(creds)).with_state(f);
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        url
    }

    fn token(secret: &str, aud: &str, mid: &str) -> String {
        let now = ratio_common::ticket::now_secs();
        let h = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let p = URL_SAFE_NO_PAD.encode(serde_json::json!({ "iss": "ratio-app-store", "aud": aud, "dest": mid, "sub": "u1", "exp": now + 60 }).to_string());
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{h}.{p}").as_bytes());
        format!("{h}.{p}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
    }

    #[tokio::test]
    async fn session_token_verifies_with_credentials_fetched_from_the_platform() {
        let fake = Arc::new(Fake { hits: AtomicUsize::new(0), secret: std::sync::Mutex::new("s3cret-1".into()) });
        let url = fake_platform(fake.clone()).await;
        let http = reqwest::Client::new();
        let cache = CredCache::new(Duration::from_secs(60));
        let CredLookup::Found(c) = cache.get(&http, &url, "ik", "promobar").await else { panic!("expected credentials") };
        let now = ratio_common::ticket::now_secs();
        let t = token("s3cret-1", "cid-promobar", "mid42");
        assert_eq!(session::verify_app_store(&t, &c.client_id, &c.client_secret, now).map(|v| v.0), Some("mid42".into()));
        assert!(session::verify_app_store(&token("forged", "cid-promobar", "mid42"), &c.client_id, &c.client_secret, now).is_none());
        cache.get(&http, &url, "ik", "promobar").await;
        assert_eq!(fake.hits.load(Ordering::SeqCst), 1, "second lookup is served from the cache");
        assert_eq!(cache.get(&http, &url, "ik", "unknown").await, CredLookup::Missing);
        assert_eq!(cache.get(&http, &url, "wrong", "other").await, CredLookup::Unavailable);
        assert_eq!(cache.get(&http, "http://127.0.0.1:1", "ik", "promobar-x").await, CredLookup::Unavailable);
    }

    #[tokio::test]
    async fn expired_entries_and_rotations_are_refetched() {
        let fake = Arc::new(Fake { hits: AtomicUsize::new(0), secret: std::sync::Mutex::new("old".into()) });
        let url = fake_platform(fake.clone()).await;
        let http = reqwest::Client::new();
        let cache = CredCache::new(Duration::from_millis(0));
        cache.get(&http, &url, "ik", "promobar").await;
        *fake.secret.lock().unwrap() = "new".into();
        let CredLookup::Found(c) = cache.get(&http, &url, "ik", "promobar").await else { panic!() };
        assert_eq!(c.client_secret, "new");
        assert_eq!(fake.hits.load(Ordering::SeqCst), 2);
        let slow = CredCache::new(Duration::from_secs(60));
        slow.get(&http, &url, "ik", "promobar").await;
        assert!(slow.refetch_if_stale(&http, &url, "ik", "promobar").await.is_none(), "no refetch within the minimum interval");
    }
}
