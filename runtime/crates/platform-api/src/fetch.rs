use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{ApiError, ApiResult};
use crate::policy::{self, Capability};
use crate::routes::Caller;
use crate::state::AppState;

const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
pub struct FetchBody {
    url: String,
    #[serde(default = "default_method")]
    method: String,
    #[serde(default)]
    headers: serde_json::Map<String, Value>,
    #[serde(default)]
    body: Option<String>,
}

fn default_method() -> String {
    "GET".into()
}

pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || o[0] == 0
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || (o[0] == 198 && (18..=19).contains(&o[1]))
                || o[0] >= 224)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let seg = v6.segments();
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg[0] & 0xfe00) == 0xfc00
                || (seg[0] & 0xffc0) == 0xfe80)
        }
    }
}

const BLOCKED_HEADERS: &[&str] = &["host", "x-ratio-ticket", "x-internal-key", "connection", "transfer-encoding", "content-length"];

pub async fn handle(State(state): State<AppState>, Caller(t): Caller, Json(req): Json<FetchBody>) -> ApiResult<Json<Value>> {
    policy::require(&t, Capability::Fetch)?;
    let manifest = state.manifest(&t.app)?;
    let url = url::Url::parse(&req.url).map_err(|_| ApiError::BadRequest("invalid url".into()))?;
    let scheme_ok = url.scheme() == "https" || (state.fetch_allow_http && url.scheme() == "http");
    if !scheme_ok {
        return Err(ApiError::Forbidden("only https is allowed".into()));
    }
    let host = url.host_str().ok_or_else(|| ApiError::BadRequest("url has no host".into()))?.to_ascii_lowercase();
    if !manifest.fetch.iter().any(|h| h.eq_ignore_ascii_case(&host)) {
        tracing::warn!(app = %t.app, mid = %t.mid, %host, "fetch host not allowlisted");
        return Err(ApiError::Forbidden(format!("{host} is not in the fetch allowlist of {}", t.app)));
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|e| ApiError::Upstream(format!("dns failed: {e}")))?
        .collect();
    let Some(addr) = addrs.first().copied() else {
        return Err(ApiError::Upstream("dns returned nothing".into()));
    };
    if addrs.iter().any(|a| !is_public(a.ip())) {
        tracing::warn!(app = %t.app, %host, "fetch host resolves to a private address");
        return Err(ApiError::Forbidden(format!("{host} resolves to a private address")));
    }
    let method = reqwest::Method::from_bytes(req.method.to_ascii_uppercase().as_bytes())
        .map_err(|_| ApiError::BadRequest("invalid method".into()))?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .resolve(&host, addr)
        .build()
        .map_err(anyhow::Error::from)?;
    let mut rb = client.request(method, url.clone());
    for (k, v) in &req.headers {
        if BLOCKED_HEADERS.contains(&k.to_ascii_lowercase().as_str()) {
            continue;
        }
        if let Some(v) = v.as_str() {
            rb = rb.header(k.as_str(), v);
        }
    }
    if let Some(b) = req.body {
        rb = rb.body(b);
    }
    let mut res = rb.send().await.map_err(|e| ApiError::Upstream(format!("fetch failed: {e}")))?;
    let status = res.status().as_u16();
    let content_type = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| ApiError::Upstream(e.to_string()))? {
        if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(ApiError::Upstream("response above 1 MB".into()));
        }
        buf.extend_from_slice(&chunk);
    }
    tracing::info!(app = %t.app, mid = %t.mid, rid = %t.rid, %host, status, "fetch");
    Ok(Json(json!({
        "status": status,
        "contentType": content_type,
        "body": String::from_utf8_lossy(&buf),
    })))
}

#[cfg(test)]
mod tests {
    use super::is_public;

    #[test]
    fn private_ranges() {
        for ip in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "2606:4700::1111"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
    }
}
