use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

struct Bucket {
    tokens: f64,
    at: Instant,
}

pub struct Limiter {
    buckets: Mutex<HashMap<String, Bucket>>,
    sems: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl Limiter {
    pub fn new() -> Self {
        Self { buckets: Mutex::new(HashMap::new()), sems: Mutex::new(HashMap::new()) }
    }

    pub fn allow(&self, key: &str, rps: u32) -> bool {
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

    #[test]
    fn bucket_runs_out() {
        let l = Limiter::new();
        let allowed = (0..10).filter(|_| l.allow("a", 2)).count();
        assert_eq!(allowed, 4);
        assert!(l.allow("b", 2));
    }

    #[test]
    fn slots_cap_concurrency() {
        let l = Limiter::new();
        let a = l.try_slot("x", 2);
        let b = l.try_slot("x", 2);
        assert!(a.is_some() && b.is_some());
        assert!(l.try_slot("x", 2).is_none());
        assert!(l.try_slot("y", 2).is_some());
        drop(a);
        assert!(l.try_slot("x", 2).is_some());
    }
}
