use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use async_trait::async_trait;
use dashmap::DashMap;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

#[async_trait]
pub trait RateStore: Send + Sync {
    async fn allow(&self, key: &str, rps: u32) -> bool;
}

#[async_trait]
pub trait SeenStore: Send + Sync {
    async fn first_seen(&self, key: &str, ttl_secs: u64) -> bool;
}

struct Bucket {
    tokens: f64,
    at: Instant,
}

#[derive(Default)]
pub struct MemoryRate {
    buckets: Mutex<HashMap<String, Bucket>>,
}

#[async_trait]
impl RateStore for MemoryRate {
    async fn allow(&self, key: &str, rps: u32) -> bool {
        let rate = rps.max(1) as f64;
        let burst = rate * 2.0;
        let now = Instant::now();
        let mut map = self.buckets.lock().expect("limiter lock");
        let b = map.entry(key.to_owned()).or_insert(Bucket { tokens: burst, at: now });
        b.tokens = (b.tokens + now.duration_since(b.at).as_secs_f64() * rate).min(burst);
        b.at = now;
        if b.tokens >= 1.0 {
            b.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

#[derive(Default)]
pub struct MemorySeen {
    seen: DashMap<String, Instant>,
}

const MEMORY_SEEN_MAX: usize = 100_000;

#[async_trait]
impl SeenStore for MemorySeen {
    async fn first_seen(&self, key: &str, ttl_secs: u64) -> bool {
        let now = Instant::now();
        let fresh = |at: &Instant| now.duration_since(*at).as_secs() < ttl_secs;
        let first = match self.seen.entry(key.to_owned()) {
            dashmap::Entry::Occupied(mut e) => {
                if fresh(e.get()) {
                    false
                } else {
                    e.insert(now);
                    true
                }
            }
            dashmap::Entry::Vacant(e) => {
                e.insert(now);
                true
            }
        };
        if self.seen.len() > MEMORY_SEEN_MAX {
            self.seen.retain(|_, at| fresh(at));
        }
        first
    }
}

pub struct RedisStore {
    conn: redis::aio::ConnectionManager,
    prefix: String,
}

impl RedisStore {
    pub async fn connect(url: &str, prefix: &str) -> anyhow::Result<Self> {
        let client = redis::Client::open(url)?;
        let conn = redis::aio::ConnectionManager::new(client).await?;
        Ok(Self { conn, prefix: prefix.to_owned() })
    }
}

#[async_trait]
impl RateStore for RedisStore {
    async fn allow(&self, key: &str, rps: u32) -> bool {
        let window = ratio_common::ticket::now_secs();
        let k = format!("{}rl:{key}:{window}", self.prefix);
        let mut conn = self.conn.clone();
        let res: redis::RedisResult<(u64,)> = redis::pipe().atomic().incr(&k, 1u64).expire(&k, 2).ignore().query_async(&mut conn).await;
        match res {
            Ok((count,)) => count <= u64::from(rps.max(1)) * 2,
            Err(e) => {
                tracing::warn!(error = %e, "redis rate check failed, allowing");
                true
            }
        }
    }
}

#[async_trait]
impl SeenStore for RedisStore {
    async fn first_seen(&self, key: &str, ttl_secs: u64) -> bool {
        let k = format!("{}seen:{key}", self.prefix);
        let mut conn = self.conn.clone();
        let res: redis::RedisResult<Option<String>> = redis::cmd("SET")
            .arg(&k)
            .arg(1)
            .arg("NX")
            .arg("EX")
            .arg(ttl_secs.max(1))
            .query_async(&mut conn)
            .await;
        match res {
            Ok(v) => v.is_some(),
            Err(e) => {
                tracing::warn!(error = %e, "redis dedupe check failed, processing");
                true
            }
        }
    }
}

pub async fn stores_from_env() -> anyhow::Result<(Arc<dyn RateStore>, Arc<dyn SeenStore>)> {
    match std::env::var("REDIS_URL").ok().filter(|u| !u.is_empty()) {
        Some(url) => {
            let store = Arc::new(RedisStore::connect(&url, &crate::env("REDIS_PREFIX", "gw:")).await?);
            tracing::info!("rate limiter and webhook dedupe use redis");
            Ok((store.clone(), store))
        }
        None => Ok((Arc::new(MemoryRate::default()), Arc::new(MemorySeen::default()))),
    }
}

pub struct Limiter {
    rate: Arc<dyn RateStore>,
    sems: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl Limiter {
    pub fn new(rate: Arc<dyn RateStore>) -> Self {
        Self { rate, sems: Mutex::new(HashMap::new()) }
    }

    pub async fn allow(&self, key: &str, rps: u32) -> bool {
        self.rate.allow(key, rps).await
    }

    fn sem(&self, app: &str, max: u32) -> Arc<Semaphore> {
        self.sems
            .lock()
            .expect("sem lock")
            .entry(app.to_owned())
            .or_insert_with(|| Arc::new(Semaphore::new(max.max(1) as usize)))
            .clone()
    }

    pub fn try_slot(&self, app: &str, max: u32) -> Option<OwnedSemaphorePermit> {
        self.sem(app, max).try_acquire_owned().ok()
    }

    pub async fn wait_slot(&self, app: &str, max: u32) -> OwnedSemaphorePermit {
        self.sem(app, max).acquire_owned().await.expect("semaphore open")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory() -> Limiter {
        Limiter::new(Arc::new(MemoryRate::default()))
    }

    #[tokio::test]
    async fn bucket_runs_out() {
        let l = memory();
        let mut allowed = 0;
        for _ in 0..10 {
            allowed += usize::from(l.allow("a", 2).await);
        }
        assert_eq!(allowed, 4);
        assert!(l.allow("b", 2).await);
    }

    #[tokio::test]
    async fn bucket_refills() {
        let l = memory();
        while l.allow("a", 50).await {}
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        assert!(l.allow("a", 50).await);
    }

    #[test]
    fn slots_cap_concurrency() {
        let l = memory();
        let a = l.try_slot("x", 2);
        let b = l.try_slot("x", 2);
        assert!(a.is_some() && b.is_some());
        assert!(l.try_slot("x", 2).is_none());
        assert!(l.try_slot("y", 2).is_some());
        drop(a);
        assert!(l.try_slot("x", 2).is_some());
    }

    #[tokio::test]
    async fn memory_seen_dedupes_until_ttl() {
        let s = MemorySeen::default();
        assert!(s.first_seen("app|e1", 60).await);
        assert!(!s.first_seen("app|e1", 60).await);
        assert!(s.first_seen("app|e2", 60).await);
        assert!(s.first_seen("other|e1", 60).await);
        assert!(s.first_seen("app|e1", 0).await, "expired entries count as new");
    }

    #[tokio::test]
    async fn memory_seen_prunes_when_full() {
        let s = MemorySeen::default();
        for i in 0..=MEMORY_SEEN_MAX {
            s.seen.insert(format!("k{i}"), Instant::now() - std::time::Duration::from_secs(120));
        }
        assert!(s.first_seen("new", 60).await);
        assert!(s.seen.len() < 10);
    }

    #[tokio::test]
    async fn redis_store_when_available() {
        let Ok(url) = std::env::var("TEST_REDIS_URL") else {
            eprintln!("TEST_REDIS_URL not set, skipping");
            return;
        };
        let prefix = format!("test:{}:", uuid::Uuid::new_v4());
        let r = RedisStore::connect(&url, &prefix).await.expect("redis connects");
        assert!(r.first_seen("app|e1", 60).await);
        assert!(!r.first_seen("app|e1", 60).await);
        assert!(r.first_seen("app|e2", 60).await);
        let mut allowed = 0;
        for _ in 0..10 {
            allowed += usize::from(RateStore::allow(&r, "a", 2).await);
        }
        assert!((4..=8).contains(&allowed), "allowed {allowed}");
        assert!(RateStore::allow(&r, "b", 2).await);
    }
}
