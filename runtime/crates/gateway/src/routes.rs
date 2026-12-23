use std::collections::HashMap;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hmac::{Hmac, Mac};
use ratio_common::manifest::{Auth, Manifest, valid_mid};
use ratio_common::ticket::{Kind, MAX_TTL_SECS, now_secs};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use axum::http::{HeaderValue, Method};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;

use crate::appcreds::CredLookup;
use crate::installs::Lookup;
use crate::invoke::InvokeError;
use crate::session;
use crate::state::AppState;

const TICKET_TTL: u64 = 30;
const SEEN_TTL: u64 = 24 * 3600;

fn err(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": code, "message": message.into() }))).into_response()
}

fn rid() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn dashboard_origins(raw: &str) -> Vec<HeaderValue> {
    raw.split(',')
        .map(str::trim)
        .filter(|o| o.starts_with("https://") || o.starts_with("http://localhost") || o.starts_with("http://127.0.0.1"))
        .filter(|o| !o.contains('*') && !o.ends_with('/'))
        .filter_map(|o| HeaderValue::from_str(o).ok())
        .collect()
}

fn admin_cors(origins: Vec<HeaderValue>) -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::POST])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
        .max_age(Duration::from_secs(600))
}

fn public_cors() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::any())
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([header::CONTENT_TYPE])
        .max_age(Duration::from_secs(600))
}

pub fn router(state: AppState) -> Router {
    let origins = dashboard_origins(&crate::env("DASHBOARD_ORIGINS", ""));
    let admin = Router::new().route("/{app}/api/{route}", post(admin_call)).layer(admin_cors(origins));
    let public = Router::new().route("/{app}/public/{route}", get(public_call).post(public_call)).layer(public_cors());
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/internal/jobs", post(internal_job))
        .route("/internal/cron", post(internal_cron))
        .merge(admin)
        .merge(public)
        .route("/{app}/webhook", post(webhook))
        .route("/{app}/oauth/callback", get(oauth_callback))
        .layer(RequestBodyLimitLayer::new(512 * 1024))
        .with_state(state)
}

fn manifest<'a>(state: &'a AppState, app: &str) -> Result<&'a Manifest, Response> {
    state.registry.get(app).ok_or_else(|| err(StatusCode::NOT_FOUND, "unknown_app", format!("no app {app}")))
}

async fn rate_ok(state: &AppState, m: &Manifest, mid: &str) -> bool {
    state.limiter.allow(&format!("{}|{mid}", m.slug), (m.limits.rps / 4).max(2)).await && state.limiter.allow(&m.slug, m.limits.rps).await
}

fn timeout(m: &Manifest) -> Duration {
    Duration::from_millis(m.limits.timeout_ms.min(60_000))
}

fn event(kind: &str, m: &Manifest, handler: &str, name: &str, mid: &str, rid: &str, body: Value, query: Value) -> Value {
    json!({ "kind": kind, "app": m.slug, "handler": handler, "name": name, "mid": mid, "rid": rid, "body": body, "query": query })
}

async fn run_sync(state: &AppState, m: &Manifest, mid: &str, kind: Kind, mut ev: Value) -> Response {
    let Some(_slot) = state.limiter.try_slot(&m.slug, m.limits.concurrency) else {
        tracing::warn!(app = %m.slug, %mid, "concurrency cap reached");
        return err(StatusCode::TOO_MANY_REQUESTS, "busy", "too many parallel calls for this app");
    };
    let r = ev["rid"].as_str().unwrap_or_default().to_owned();
    ev["ticket"] = Value::String(state.signer.mint(&m.slug, mid, &r, kind, TICKET_TTL));
    let started = std::time::Instant::now();
    let out = state.invoker.call(&m.slug, &ev, timeout(m)).await;
    let ms = started.elapsed().as_millis() as u64;
    match out {
        Ok(reply) => {
            tracing::info!(app = %m.slug, %mid, rid = %r, handler = %ev["handler"], status = reply.status, ms, "invoke");
            (StatusCode::from_u16(reply.status).unwrap_or(StatusCode::OK), Json(reply.body)).into_response()
        }
        Err(InvokeError::Timeout) => {
            tracing::warn!(app = %m.slug, %mid, rid = %r, ms, "invoke timed out");
            err(StatusCode::GATEWAY_TIMEOUT, "timeout", "the app did not answer in time")
        }
        Err(e) => {
            tracing::error!(app = %m.slug, %mid, rid = %r, error = %e, ms, "invoke failed");
            err(StatusCode::BAD_GATEWAY, "app_error", "the app failed")
        }
    }
}

fn run_async(state: &AppState, m: &Manifest, mid: &str, kind: Kind, ev: Value) {
    let st = state.clone();
    let app = m.slug.clone();
    let mid = mid.to_owned();
    let max = m.limits.concurrency;
    let to = timeout(m);
    tokio::spawn(async move {
        let _slot = st.limiter.wait_slot(&app, max).await;
        let r = ev["rid"].as_str().unwrap_or_default().to_owned();
        let signer_state = st.clone();
        let (a, m2) = (app.clone(), mid.clone());
        st.invoker.clone().call_async(app, ev, to, move || signer_state.signer.mint(&a, &m2, &r, kind, MAX_TTL_SECS.min(TICKET_TTL))).await;
    });
}

fn json_body(body: &Bytes) -> Result<Value, Response> {
    if body.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(body).map_err(|_| err(StatusCode::BAD_REQUEST, "bad_json", "body must be JSON"))
}

async fn admin_call(
    State(state): State<AppState>,
    Path((app, route)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let m = match manifest(&state, &app) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let lookup = state.creds.get(&state.http, &state.platform_url, &state.secrets.internal_key, &app).await;
    let mut from_store = match &lookup {
        CredLookup::Found(c) => session::verify_app_store(token, &c.client_id, &c.client_secret, now_secs()),
        _ => None,
    };
    if from_store.is_none() && matches!(lookup, CredLookup::Found(_)) && !token.is_empty() {
        if let Some(c) = state.creds.refetch_if_stale(&state.http, &state.platform_url, &state.secrets.internal_key, &app).await {
            from_store = session::verify_app_store(token, &c.client_id, &c.client_secret, now_secs());
        }
    }
    let dev = || {
        state.dev_sessions.then(|| state.secrets.session_key.as_deref().and_then(|k| session::verify(token, k, now_secs()))).flatten()
    };
    let mid = match (from_store, lookup) {
        (Some((mid, _user)), _) => mid,
        (None, lookup) => match dev() {
            Some(c) => c.mid,
            None => {
                return match lookup {
                    CredLookup::Unavailable => err(StatusCode::SERVICE_UNAVAILABLE, "unavailable", "app credentials are unavailable, try again later"),
                    CredLookup::Missing => err(StatusCode::UNAUTHORIZED, "unknown_app_credentials", format!("no client credentials are registered for {app}")),
                    CredLookup::Found(_) => err(StatusCode::UNAUTHORIZED, "unauthorized", "dashboard session required"),
                };
            }
        },
    };
    let claims = session::Claims { mid, exp: 0 };
    match m.routes.get(&route) {
        Some(r) if r.auth == Auth::Admin => {}
        _ => return err(StatusCode::NOT_FOUND, "unknown_route", format!("{app} has no admin route {route}")),
    }
    if !rate_ok(&state, m, &claims.mid).await {
        return err(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "slow down");
    }
    let body = match json_body(&body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let ev = event("route", m, &route, &route, &claims.mid, &rid(), body, json!(query));
    run_sync(&state, m, &claims.mid, Kind::Admin, ev).await
}

async fn public_call(
    State(state): State<AppState>,
    Path((app, route)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let m = match manifest(&state, &app) {
        Ok(m) => m,
        Err(r) => return r,
    };
    match m.routes.get(&route) {
        Some(r) if r.auth == Auth::Public => {}
        _ => return err(StatusCode::NOT_FOUND, "unknown_route", format!("{app} has no public route {route}")),
    }
    let mid = query.get("mid").cloned().unwrap_or_default();
    if !valid_mid(&mid) {
        return err(StatusCode::BAD_REQUEST, "bad_mid", "mid query parameter required");
    }
    if !rate_ok(&state, m, &mid).await {
        return err(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "slow down");
    }
    match state.installs.check(&state.http, &state.platform_url, &state.secrets.internal_key, &m.slug, &mid).await {
        Lookup::Installed => {}
        Lookup::NotInstalled => return err(StatusCode::NOT_FOUND, "not_found", "not found"),
        Lookup::Unknown => return err(StatusCode::SERVICE_UNAVAILABLE, "unavailable", "try again later"),
    }
    let body = match json_body(&body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let ev = event("public", m, &route, &route, &mid, &rid(), body, json!(query));
    let mut res = run_sync(&state, m, &mid, Kind::Public, ev).await;
    if res.status() == StatusCode::OK {
        res.headers_mut().insert(header::CACHE_CONTROL, "public, max-age=30".parse().expect("header"));
    }
    res
}

pub const SIGNATURE_HEADER: &str = "x-gokwik-signature";
pub const SIGNATURE_TOLERANCE_SECS: u64 = 300;

pub fn signature_ok(secret: &str, body: &[u8], header: &str, now: u64) -> bool {
    let mut t: Option<&str> = None;
    let mut v1: Vec<String> = Vec::new();
    for part in header.split(',') {
        let Some((k, v)) = part.split_once('=') else { continue };
        match k.trim() {
            "t" => {
                let v = v.trim();
                if t.is_some() || v.is_empty() || v.len() > 12 || !v.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
                t = Some(v);
            }
            "v1" => {
                let v = v.trim().to_ascii_lowercase();
                if v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()) {
                    v1.push(v);
                }
            }
            _ => {}
        }
    }
    let Some(t) = t else { return false };
    if v1.is_empty() {
        return false;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac key");
    mac.update(t.as_bytes());
    mac.update(b".");
    mac.update(body);
    let expected = hex::encode(mac.finalize().into_bytes());
    let matched = v1.iter().any(|c| bool::from(c.as_bytes().ct_eq(expected.as_bytes())));
    let ts: u64 = t.parse().unwrap_or(0);
    matched && now.abs_diff(ts) <= SIGNATURE_TOLERANCE_SECS
}

pub fn hmac_ok(secret: &str, body: &[u8], provided: &str) -> bool {
    let provided = provided.strip_prefix("sha256=").unwrap_or(provided);
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac key");
    mac.update(body);
    let digest = mac.finalize().into_bytes();
    let hex = hex::encode(digest);
    let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, digest);
    bool::from(provided.as_bytes().ct_eq(hex.as_bytes())) || bool::from(provided.as_bytes().ct_eq(b64.as_bytes()))
}

fn header_or_field(headers: &HeaderMap, name: &str, body: &Value, fields: &[&str]) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .or_else(|| fields.iter().find_map(|f| body.get(*f).and_then(Value::as_str).map(str::to_owned)))
}

async fn webhook(State(state): State<AppState>, Path(app): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    let m = match manifest(&state, &app) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let creds = match state.creds.get(&state.http, &state.platform_url, &state.secrets.internal_key, &app).await {
        CredLookup::Found(c) => c,
        CredLookup::Missing => return err(StatusCode::UNAUTHORIZED, "unknown_app_credentials", format!("no client credentials are registered for {app}")),
        CredLookup::Unavailable => return err(StatusCode::SERVICE_UNAVAILABLE, "unavailable", "app credentials are unavailable, try again later"),
    };
    let signed = headers.get(SIGNATURE_HEADER).and_then(|v| v.to_str().ok()).unwrap_or("");
    let legacy = if crate::env("LEGACY_WEBHOOK_SIGNATURE", "false") == "true" {
        headers.get("x-ratio-hmac-sha256").and_then(|v| v.to_str().ok()).unwrap_or("")
    } else {
        ""
    };
    let check = |secret: &str| (!signed.is_empty() && signature_ok(secret, &body, signed, now_secs())) || (!legacy.is_empty() && hmac_ok(secret, &body, legacy));
    let mut ok = check(&creds.client_secret);
    if !ok && (!signed.is_empty() || !legacy.is_empty()) {
        if let Some(c) = state.creds.refetch_if_stale(&state.http, &state.platform_url, &state.secrets.internal_key, &app).await {
            ok = check(&c.client_secret);
        }
    }
    if !ok {
        tracing::warn!(%app, "webhook signature rejected");
        return err(StatusCode::UNAUTHORIZED, "bad_signature", "invalid webhook signature");
    }
    let payload = match json_body(&body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let topic = header_or_field(&headers, "x-webhook-topic", &payload, &[])
        .or_else(|| header_or_field(&headers, "x-gokwik-event-type", &payload, &["event_type", "eventType", "topic", "event"]))
        .unwrap_or_default();
    let mid = header_or_field(&headers, "x-merchant-id", &payload, &["merchant_id", "merchantId", "storeId"])
        .or_else(|| payload.get("data").and_then(|d| d.get("merchant_id")).and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default();
    if !valid_mid(&mid) {
        return err(StatusCode::BAD_REQUEST, "bad_mid", "webhook has no merchant id");
    }
    let Some(handler) = m.webhooks.get(&topic) else {
        tracing::info!(%app, %topic, "webhook topic not subscribed, acknowledged");
        return (StatusCode::OK, Json(json!({ "ok": true, "ignored": true }))).into_response();
    };
    let event_id = header_or_field(&headers, "x-gokwik-event-id", &payload, &["event_id", "eventId"])
        .or_else(|| Some(format!("{topic}:{mid}:{}", &hex::encode(<Sha256 as sha2::Digest>::digest(&body))[..32])));
    if let Some(id) = &event_id {
        if !state.seen_events.first_seen(&format!("{app}|{id}"), SEEN_TTL).await {
            tracing::info!(%app, %mid, event_id = %id, "duplicate webhook skipped");
            return (StatusCode::OK, Json(json!({ "ok": true, "duplicate": true }))).into_response();
        }
    }
    let r = rid();
    tracing::info!(%app, %mid, %topic, rid = %r, "webhook accepted");
    run_async(&state, m, &mid, Kind::Webhook, event("webhook", m, handler, &topic, &mid, &r, payload, Value::Null));
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
}

async fn oauth_callback(State(state): State<AppState>, Path(app): Path<String>, Query(q): Query<Callback>) -> Response {
    let m = match manifest(&state, &app) {
        Ok(m) => m.clone(),
        Err(r) => return r,
    };
    let Some(code) = q.code.filter(|c| !c.is_empty() && c.len() < 2048) else {
        return err(StatusCode::BAD_REQUEST, "no_code", "missing code");
    };
    let res = state
        .http
        .post(format!("{}/internal/oauth/exchange", state.platform_url))
        .header("x-internal-key", &state.secrets.internal_key)
        .json(&json!({ "app": app, "code": code, "redirect_uri": format!("{}/{app}/oauth/callback", state.public_base) }))
        .send()
        .await;
    let res = match res {
        Ok(r) => r,
        Err(e) => return err(StatusCode::BAD_GATEWAY, "platform_unreachable", e.to_string()),
    };
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        tracing::warn!(%app, %status, "install exchange failed");
        return err(StatusCode::BAD_GATEWAY, "install_failed", text);
    }
    let mid = res.json::<Value>().await.ok().and_then(|v| v["mid"].as_str().map(str::to_owned)).unwrap_or_default();
    if valid_mid(&mid) {
        state.installs.store(&app, &mid, true);
    }
    if let Some(handler) = &m.on_install {
        run_async(&state, &m, &mid, Kind::Install, event("install", &m, handler, "install", &mid, &rid(), Value::Null, Value::Null));
    }
    if state.admin_redirect.is_empty() {
        return (StatusCode::OK, Json(json!({ "installed": true, "mid": mid }))).into_response();
    }
    Redirect::to(&state.admin_redirect.replace("{app}", &app).replace("{mid}", &mid)).into_response()
}

fn internal_ok(state: &AppState, headers: &HeaderMap) -> bool {
    let given = headers.get("x-internal-key").and_then(|v| v.to_str().ok()).unwrap_or("");
    given.as_bytes().ct_eq(state.secrets.internal_key.as_bytes()).into()
}

#[derive(Deserialize)]
struct JobBody {
    app: String,
    mid: String,
    job: String,
    #[serde(default)]
    data: Value,
}

async fn internal_job(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<JobBody>) -> Response {
    if !internal_ok(&state, &headers) {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "internal key required");
    }
    let m = match manifest(&state, &b.app) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let Some(handler) = m.jobs.get(&b.job) else {
        return err(StatusCode::NOT_FOUND, "unknown_job", b.job);
    };
    if !valid_mid(&b.mid) {
        return err(StatusCode::BAD_REQUEST, "bad_mid", "invalid mid");
    }
    run_async(&state, m, &b.mid, Kind::Job, event("job", m, handler, &b.job, &b.mid, &rid(), b.data, Value::Null));
    (StatusCode::ACCEPTED, Json(json!({ "queued": true }))).into_response()
}

#[derive(Deserialize)]
struct CronBody {
    app: String,
    name: String,
}

async fn internal_cron(State(state): State<AppState>, headers: HeaderMap, Json(b): Json<CronBody>) -> Response {
    if !internal_ok(&state, &headers) {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "internal key required");
    }
    let m = match manifest(&state, &b.app) {
        Ok(m) => m.clone(),
        Err(r) => return r,
    };
    let Some(cron) = m.cron.get(&b.name) else {
        return err(StatusCode::NOT_FOUND, "unknown_cron", b.name);
    };
    let res = state
        .http
        .get(format!("{}/internal/installs/{}", state.platform_url, b.app))
        .header("x-internal-key", &state.secrets.internal_key)
        .send()
        .await;
    let mids: Vec<String> = match res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| serde_json::from_value(v["mids"].clone()).ok())
            .unwrap_or_default(),
        Ok(r) => return err(StatusCode::BAD_GATEWAY, "platform_error", r.status().to_string()),
        Err(e) => return err(StatusCode::BAD_GATEWAY, "platform_unreachable", e.to_string()),
    };
    for mid in &mids {
        run_async(&state, &m, mid, Kind::Cron, event("cron", &m, &cron.handler, &b.name, mid, &rid(), Value::Null, Value::Null));
    }
    (StatusCode::ACCEPTED, Json(json!({ "queued": mids.len() }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::{dashboard_origins, hmac_ok, signature_ok};

    fn sign(secret: &str, t: u64, body: &[u8]) -> String {
        use hmac::{Hmac, Mac};
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{t}.").as_bytes());
        mac.update(body);
        format!("t={t},v1={}", hex::encode(mac.finalize().into_bytes()))
    }

    #[test]
    fn gokwik_signature_scheme() {
        let body = br#"{"event_type":"orders/create","merchant_id":"m1"}"#;
        let h = sign("s", 1000, body);
        assert!(signature_ok("s", body, &h, 1000));
        assert!(signature_ok("s", body, &h, 1299));
        assert!(!signature_ok("s", body, &h, 1301), "stale timestamp");
        assert!(!signature_ok("other", body, &h, 1000), "wrong secret");
        assert!(!signature_ok("s", b"{}", &h, 1000), "tampered body");
        assert!(!signature_ok("s", body, "v1=abc", 1000), "no timestamp");
        assert!(!signature_ok("s", body, &format!("t=1000,t=1001,{}", &h[7..]), 1000), "duplicate t");
        let rotated = format!("{},v1={}", h, "0".repeat(64));
        assert!(signature_ok("s", body, &rotated, 1000), "any v1 may match");
    }

    #[test]
    fn dashboard_origins_are_exact_https_only() {
        let got = dashboard_origins("https://mdashboard.gokwik.co, http://evil.com,https://*.gokwik.co,https://a.dev/ ,http://localhost:5173,");
        let got: Vec<&str> = got.iter().map(|h| h.to_str().unwrap()).collect();
        assert_eq!(got, vec!["https://mdashboard.gokwik.co", "http://localhost:5173"]);
    }

    #[test]
    fn hmac_hex_and_base64() {
        use hmac::{Hmac, Mac};
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(b"s").unwrap();
        mac.update(b"{}");
        let d = mac.finalize().into_bytes();
        assert!(hmac_ok("s", b"{}", &hex::encode(d)));
        assert!(hmac_ok("s", b"{}", &format!("sha256={}", hex::encode(d))));
        assert!(hmac_ok("s", b"{}", &base64::Engine::encode(&base64::engine::general_purpose::STANDARD, d)));
        assert!(!hmac_ok("other", b"{}", &hex::encode(d)));
        assert!(!hmac_ok("s", b"{\"x\":1}", &hex::encode(d)));
    }
}
