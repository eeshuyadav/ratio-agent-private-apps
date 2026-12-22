use std::time::Duration;

use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;

use crate::error::{ApiError, ApiResult};
use crate::policy::{self, Capability};
use crate::routes::{Caller, Internal};
use crate::state::{AppState, Inner};

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    merchant_id: Option<String>,
    error: Option<String>,
}

fn now() -> i64 {
    ratio_common::ticket::now_secs() as i64
}

fn mid_from_jwt(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    let v: Value = serde_json::from_slice(&raw).ok()?;
    v.get("merchant_id").or_else(|| v.get("sub")).and_then(Value::as_str).map(str::to_owned)
}

async fn token_call(state: &Inner, app: &str, body: Value) -> ApiResult<TokenResponse> {
    if state.ratio_base.is_empty() {
        return Err(ApiError::Unavailable("RATIO_API_BASE_URL is not set".into()));
    }
    let creds = state.secrets.apps.get(app).ok_or_else(|| ApiError::Unavailable(format!("no client credentials for {app}")))?;
    let mut body = body;
    body["clientId"] = json!(creds.client_id);
    body["clientSecret"] = json!(creds.client_secret);
    let res = state
        .http
        .post(format!("{}/api/v1/oauth/token", state.ratio_base))
        .json(&body)
        .send()
        .await
        .map_err(|e| ApiError::Upstream(format!("token endpoint unreachable: {e}")))?;
    let status = res.status();
    let parsed: TokenResponse = res.json().await.map_err(|_| ApiError::Upstream(format!("token endpoint returned non JSON ({status})")))?;
    if !status.is_success() || parsed.access_token.is_none() {
        return Err(ApiError::Upstream(format!("token endpoint error {status} {}", parsed.error.unwrap_or_default())));
    }
    Ok(parsed)
}

async fn store_tokens(state: &Inner, app: &str, mid: &str, t: &TokenResponse) -> ApiResult<()> {
    let aad = format!("{app}|{mid}");
    let access = state.cipher.seal(t.access_token.as_deref().unwrap_or(""), &aad)?;
    let refresh = state.cipher.seal(t.refresh_token.as_deref().unwrap_or(""), &aad)?;
    let expires = now() + t.expires_in.unwrap_or(3600) - 60;
    sqlx::query(
        "INSERT INTO oauth_tokens (app, merchant_id, access_token, refresh_token, expires_at) VALUES (?, ?, ?, ?, ?) \
         ON DUPLICATE KEY UPDATE access_token = VALUES(access_token), refresh_token = VALUES(refresh_token), expires_at = VALUES(expires_at)",
    )
    .bind(app)
    .bind(mid)
    .bind(access)
    .bind(refresh)
    .bind(expires)
    .execute(&state.platform_db)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
pub struct ExchangeBody {
    app: String,
    code: String,
    redirect_uri: String,
}

pub async fn exchange(State(state): State<AppState>, _: Internal, Json(b): Json<ExchangeBody>) -> ApiResult<Json<Value>> {
    state.manifest(&b.app)?;
    let t = token_call(
        &state,
        &b.app,
        json!({ "grant_type": "authorization_code", "code": b.code, "redirectUri": b.redirect_uri }),
    )
    .await?;
    let mid = t
        .merchant_id
        .clone()
        .or_else(|| t.access_token.as_deref().and_then(mid_from_jwt))
        .ok_or_else(|| ApiError::Upstream("no merchant_id in token response".into()))?;
    if !ratio_common::manifest::valid_mid(&mid) {
        return Err(ApiError::Upstream("token response has an invalid merchant_id".into()));
    }
    store_tokens(&state, &b.app, &mid, &t).await?;
    tracing::info!(app = %b.app, %mid, "installed");
    Ok(Json(json!({ "mid": mid })))
}

pub async fn installs(State(state): State<AppState>, _: Internal, Path(app): Path<String>) -> ApiResult<Json<Value>> {
    state.manifest(&app)?;
    let rows = sqlx::query("SELECT merchant_id FROM oauth_tokens WHERE app = ? ORDER BY merchant_id")
        .bind(&app)
        .fetch_all(&state.platform_db)
        .await?;
    let mids: Vec<String> = rows.iter().filter_map(|r| r.try_get("merchant_id").ok()).collect();
    Ok(Json(json!({ "mids": mids })))
}

async fn access_token(state: &Inner, app: &str, mid: &str) -> ApiResult<String> {
    let aad = format!("{app}|{mid}");
    let row = sqlx::query("SELECT access_token, expires_at FROM oauth_tokens WHERE app = ? AND merchant_id = ?")
        .bind(app)
        .bind(mid)
        .fetch_optional(&state.platform_db)
        .await?
        .ok_or_else(|| ApiError::Forbidden(format!("{app} is not installed for this merchant")))?;
    let expires: i64 = row.try_get("expires_at")?;
    if expires > now() {
        return Ok(state.cipher.open(&row.try_get::<String, _>("access_token")?, &aad)?);
    }
    let mut tx = state.platform_db.begin().await?;
    let row = sqlx::query("SELECT access_token, refresh_token, expires_at FROM oauth_tokens WHERE app = ? AND merchant_id = ? FOR UPDATE")
        .bind(app)
        .bind(mid)
        .fetch_one(&mut *tx)
        .await?;
    if row.try_get::<i64, _>("expires_at")? > now() {
        tx.commit().await?;
        return Ok(state.cipher.open(&row.try_get::<String, _>("access_token")?, &aad)?);
    }
    let refresh = state.cipher.open(&row.try_get::<String, _>("refresh_token")?, &aad)?;
    let t = token_call(state, app, json!({ "grant_type": "refresh_token", "refresh_token": refresh })).await?;
    let access = state.cipher.seal(t.access_token.as_deref().unwrap_or(""), &aad)?;
    let refresh = state.cipher.seal(t.refresh_token.as_deref().unwrap_or(""), &aad)?;
    sqlx::query("UPDATE oauth_tokens SET access_token = ?, refresh_token = ?, expires_at = ? WHERE app = ? AND merchant_id = ?")
        .bind(access)
        .bind(refresh)
        .bind(now() + t.expires_in.unwrap_or(3600) - 60)
        .bind(app)
        .bind(mid)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    tracing::info!(%app, %mid, "token refreshed");
    Ok(t.access_token.unwrap_or_default())
}

#[derive(Deserialize)]
pub struct RatioBody {
    #[serde(default = "get_method")]
    method: String,
    path: String,
    #[serde(default)]
    query: serde_json::Map<String, Value>,
    #[serde(default)]
    body: Option<Value>,
}

fn get_method() -> String {
    "GET".into()
}

pub async fn handle(State(state): State<AppState>, Caller(t): Caller, Json(b): Json<RatioBody>) -> ApiResult<Json<Value>> {
    policy::require(&t, Capability::Ratio)?;
    let path_ok = b.path.starts_with("/api/v1/")
        && !b.path.contains("..")
        && !b.path.contains("/oauth/")
        && b.path.bytes().all(|c| c.is_ascii_alphanumeric() || b"/-_.".contains(&c));
    if !path_ok {
        return Err(ApiError::Forbidden("path must be a Ratio /api/v1/ resource".into()));
    }
    let method = match b.method.to_ascii_uppercase().as_str() {
        m @ ("GET" | "POST" | "PUT" | "PATCH" | "DELETE") => reqwest::Method::from_bytes(m.as_bytes()).expect("valid method"),
        _ => return Err(ApiError::BadRequest("invalid method".into())),
    };
    let token = access_token(&state, &t.app, &t.mid).await?;
    let query: Vec<(String, String)> = b
        .query
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string())))
        .collect();
    let mut rb = state.http.request(method, format!("{}{}", state.ratio_base, b.path)).bearer_auth(token).query(&query);
    if let Some(body) = b.body {
        rb = rb.json(&body);
    }
    let res = rb.send().await.map_err(|e| ApiError::Upstream(format!("ratio unreachable: {e}")))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    tracing::info!(app = %t.app, mid = %t.mid, rid = %t.rid, path = %b.path, status, "ratio");
    Ok(Json(json!({ "status": status, "body": body })))
}

pub fn internal_router(state: AppState, dev_install: bool) -> Router {
    let mut r = Router::new().route("/internal/installs/{app}/{mid}", get(installed));
    if dev_install {
        tracing::warn!("dev install route enabled");
        r = r.route("/internal/dev/install", post(dev_install_handler));
    }
    r.layer(tower_http::timeout::TimeoutLayer::with_status_code(axum::http::StatusCode::GATEWAY_TIMEOUT, Duration::from_secs(5)))
        .with_state(state)
}

pub async fn installed(State(state): State<AppState>, _: Internal, Path((app, mid)): Path<(String, String)>) -> ApiResult<Json<Value>> {
    state.manifest(&app)?;
    if !ratio_common::manifest::valid_mid(&mid) {
        return Ok(Json(json!({ "installed": false })));
    }
    let row = sqlx::query("SELECT 1 AS one FROM oauth_tokens WHERE app = ? AND merchant_id = ? LIMIT 1")
        .bind(&app)
        .bind(&mid)
        .fetch_optional(&state.platform_db)
        .await?;
    Ok(Json(json!({ "installed": row.is_some() })))
}

#[derive(Deserialize)]
pub struct DevInstallBody {
    app: String,
    mid: String,
}

async fn dev_install_handler(State(state): State<AppState>, _: Internal, Json(b): Json<DevInstallBody>) -> ApiResult<Json<Value>> {
    state.manifest(&b.app)?;
    if !ratio_common::manifest::valid_mid(&b.mid) {
        return Err(ApiError::BadRequest("invalid merchant id".into()));
    }
    let t = TokenResponse {
        access_token: Some(format!("dev-{}", uuid::Uuid::new_v4())),
        refresh_token: Some(String::new()),
        expires_in: Some(10 * 365 * 24 * 3600),
        merchant_id: Some(b.mid.clone()),
        error: None,
    };
    store_tokens(&state, &b.app, &b.mid, &t).await?;
    tracing::info!(app = %b.app, mid = %b.mid, "dev install");
    Ok(Json(json!({ "mid": b.mid, "installed": true })))
}
