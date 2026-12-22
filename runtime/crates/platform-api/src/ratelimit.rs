use std::sync::Mutex;
use std::time::Instant;

use dashmap::DashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Read,
    Write,
}

#[derive(Debug, Clone, Copy)]
pub struct Bucket {
    tokens: f64,
    last: Instant,
}

impl Bucket {
    pub fn full(rate: f64, now: Instant) -> Self {
        Self { tokens: rate, last: now }
    }

    pub fn take(&mut self, rate: f64, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.tokens = (self.tokens + elapsed * rate).min(rate);
        self.last = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

pub struct RateLimiter {
    pub read_rps: f64,
    pub write_rps: f64,
    buckets: DashMap<(String, Kind), Mutex<Bucket>>,
}

impl RateLimiter {
    pub fn new(read_rps: f64, write_rps: f64) -> Self {
        Self { read_rps, write_rps, buckets: DashMap::new() }
    }

    pub fn allow(&self, app: &str, kind: Kind) -> bool {
        let rate = match kind {
            Kind::Read => self.read_rps,
            Kind::Write => self.write_rps,
        };
        let now = Instant::now();
        let entry = self.buckets.entry((app.to_owned(), kind)).or_insert_with(|| Mutex::new(Bucket::full(rate, now)));
        let mut b = entry.lock().unwrap_or_else(|p| p.into_inner());
        b.take(rate, now)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn bucket_refills_at_its_rate() {
        let t0 = Instant::now();
        let mut b = Bucket::full(25.0, t0);
        assert_eq!((0..40).filter(|_| b.take(25.0, t0)).count(), 25);
        assert!(!b.take(25.0, t0 + Duration::from_millis(10)));
        assert!(b.take(25.0, t0 + Duration::from_millis(60)));
        let later = t0 + Duration::from_secs(10);
        assert_eq!((0..40).filter(|_| b.take(25.0, later)).count(), 25, "never holds more than one second of tokens");
    }

    #[test]
    fn apps_and_kinds_have_separate_buckets() {
        let r = RateLimiter::new(3.0, 2.0);
        assert_eq!((0..5).filter(|_| r.allow("a", Kind::Write)).count(), 2);
        assert_eq!((0..5).filter(|_| r.allow("a", Kind::Read)).count(), 3);
        assert_eq!((0..5).filter(|_| r.allow("b", Kind::Write)).count(), 2);
    }
}
