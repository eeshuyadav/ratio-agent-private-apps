use std::time::Duration;

use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

use aws_sdk_dynamodb::types::{AttributeValue, ReturnValue};
use ratio_common::manifest::PLATFORM_TABLE;

use crate::dynamo::{api_error, is_conditional};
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
    let creds = crate::appcreds::load(&state.dynamo, &state.cipher, app)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("no client credentials stored for {app}")))?;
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

fn token_key(app: &str, mid: &str) -> HashMap<String, AttributeValue> {
    HashMap::from([("PK".to_owned(), AttributeValue::S(format!("APP#{app}"))), ("SK".to_owned(), AttributeValue::S(format!("M#{mid}")))])
}

fn attr_s(item: &HashMap<String, AttributeValue>, k: &str) -> ApiResult<String> {
    item.get(k).and_then(|a| a.as_s().ok()).cloned().ok_or_else(|| ApiError::Internal(anyhow::anyhow!("token row has no {k}")))
}

fn attr_n(item: &HashMap<String, AttributeValue>, k: &str) -> i64 {
    item.get(k).and_then(|a| a.as_n().ok()).and_then(|n| n.parse().ok()).unwrap_or(0)
}

fn token_item(state: &Inner, app: &str, mid: &str, t: &TokenResponse) -> ApiResult<HashMap<String, AttributeValue>> {
    let aad = format!("{app}|{mid}");
    let mut item = token_key(app, mid);
    item.insert("type".into(), AttributeValue::S("OAUTH".into()));
    item.insert("access_token".into(), AttributeValue::S(state.cipher.seal(t.access_token.as_deref().unwrap_or(""), &aad)?));
    item.insert("refresh_token".into(), AttributeValue::S(state.cipher.seal(t.refresh_token.as_deref().unwrap_or(""), &aad)?));
    item.insert("expires_at".into(), AttributeValue::N((now() + t.expires_in.unwrap_or(3600) - 60).to_string()));
    item.insert("updated_at".into(), AttributeValue::N(now().to_string()));
    Ok(item)
}

async fn store_tokens(state: &Inner, app: &str, mid: &str, t: &TokenResponse) -> ApiResult<()> {
    state
        .dynamo
        .put_item()
        .table_name(PLATFORM_TABLE)
        .set_item(Some(token_item(state, app, mid, t)?))
        .send()
        .await
        .map_err(api_error)?;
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
    let (st, app, m) = (state.clone(), b.app.clone(), mid.clone());
    tokio::spawn(async move {
        let _ = register_webhooks(&st, &app, &m).await;
    });
    Ok(Json(json!({ "mid": mid })))
}

pub async fn installs(State(state): State<AppState>, _: Internal, Path(app): Path<String>) -> ApiResult<Json<Value>> {
    state.manifest(&app)?;
    let mut mids = Vec::new();
    let mut start = None;
    loop {
        let out = state
            .dynamo
            .query()
            .table_name(PLATFORM_TABLE)
            .key_condition_expression("PK = :pk AND begins_with(SK, :m)")
            .expression_attribute_values(":pk", AttributeValue::S(format!("APP#{app}")))
            .expression_attribute_values(":m", AttributeValue::S("M#".into()))
            .projection_expression("SK")
            .set_exclusive_start_key(start)
            .send()
            .await
            .map_err(api_error)?;
        mids.extend(out.items().iter().filter_map(|i| i.get("SK")?.as_s().ok()?.strip_prefix("M#").map(str::to_owned)));
        start = out.last_evaluated_key().cloned();
        if start.is_none() {
            break;
        }
    }
    mids.sort();
    Ok(Json(json!({ "mids": mids })))
}

async fn read_tokens(state: &Inner, app: &str, mid: &str) -> ApiResult<Option<HashMap<String, AttributeValue>>> {
    let out = state
        .dynamo
        .get_item()
        .table_name(PLATFORM_TABLE)
        .set_key(Some(token_key(app, mid)))
        .consistent_read(true)
        .send()
        .await
        .map_err(api_error)?;
    Ok(out.item().cloned())
}

async fn access_token(state: &Inner, app: &str, mid: &str) -> ApiResult<String> {
    let aad = format!("{app}|{mid}");
    let row = read_tokens(state, app, mid).await?.ok_or_else(|| ApiError::Forbidden(format!("{app} is not installed for this merchant")))?;
    if attr_n(&row, "expires_at") > now() {
        return Ok(state.cipher.open(&attr_s(&row, "access_token")?, &aad)?);
    }
    let lease = now() + 15;
    let claimed = state
        .dynamo
        .update_item()
        .table_name(PLATFORM_TABLE)
        .set_key(Some(token_key(app, mid)))
        .update_expression("SET #l = :lease")
        .condition_expression("attribute_exists(PK) AND (attribute_not_exists(#l) OR #l < :now)")
        .expression_attribute_names("#l", "lease")
        .expression_attribute_values(":lease", AttributeValue::N(lease.to_string()))
        .expression_attribute_values(":now", AttributeValue::N(now().to_string()))
        .return_values(ReturnValue::AllNew)
        .send()
        .await;
    let row = match claimed {
        Ok(out) => out.attributes().cloned().unwrap_or_default(),
        Err(e) if is_conditional(&e) => {
            for _ in 0..20 {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                if let Some(r) = read_tokens(state, app, mid).await? {
                    if attr_n(&r, "expires_at") > now() {
                        return Ok(state.cipher.open(&attr_s(&r, "access_token")?, &aad)?);
                    }
                }
            }
            return Err(ApiError::Unavailable("token refresh in progress".into()));
        }
        Err(e) => return Err(api_error(e)),
    };
    if attr_n(&row, "expires_at") > now() {
        return Ok(state.cipher.open(&attr_s(&row, "access_token")?, &aad)?);
    }
    let refresh = state.cipher.open(&attr_s(&row, "refresh_token")?, &aad)?;
    let mut t = match token_call(state, app, json!({ "grant_type": "refresh_token", "refresh_token": &refresh })).await {
        Ok(t) => t,
        Err(e) => {
            release_lease(state, app, mid, lease).await;
            tracing::warn!(%app, %mid, error = %e, "token refresh failed");
            return Err(match e {
                ApiError::Upstream(m) => ApiError::Upstream(format!("token refresh failed: {m}")),
                other => other,
            });
        }
    };
    if t.refresh_token.as_deref().unwrap_or("").is_empty() {
        t.refresh_token = Some(refresh);
    }
    state
        .dynamo
        .put_item()
        .table_name(PLATFORM_TABLE)
        .set_item(Some(token_item(state, app, mid, &t)?))
        .condition_expression("#l = :lease")
        .expression_attribute_names("#l", "lease")
        .expression_attribute_values(":lease", AttributeValue::N(lease.to_string()))
        .send()
        .await
        .map_err(api_error)?;
    tracing::info!(%app, %mid, "token refreshed");
    Ok(t.access_token.unwrap_or_default())
}

async fn release_lease(state: &Inner, app: &str, mid: &str, lease: i64) {
    let _ = state
        .dynamo
        .update_item()
        .table_name(PLATFORM_TABLE)
        .set_key(Some(token_key(app, mid)))
        .update_expression("REMOVE #l")
        .condition_expression("#l = :lease")
        .expression_attribute_names("#l", "lease")
        .expression_attribute_values(":lease", AttributeValue::N(lease.to_string()))
        .send()
        .await;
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
        && !b.path.split('/').any(|seg| seg.eq_ignore_ascii_case("oauth"))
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

pub async fn register_webhooks(state: &Inner, app: &str, mid: &str) -> ApiResult<Vec<Value>> {
    let m = state.manifest(app)?;
    if m.webhooks.is_empty() || state.ratio_base.is_empty() || state.public_gateway_url.is_empty() {
        tracing::info!(%app, %mid, "webhook registration skipped: no webhooks, RATIO_API_BASE_URL or PUBLIC_GATEWAY_URL");
        return Ok(vec![]);
    }
    let token = access_token(state, app, mid).await?;
    if token.starts_with("dev-") {
        return Ok(vec![]);
    }
    let url = format!("{}/{app}/webhook", state.public_gateway_url);
    let mut out = Vec::new();
    for topic in m.webhooks.keys() {
        let res = state
            .http
            .post(format!("{}/api/v1/app-webhooks", state.ratio_base))
            .bearer_auth(&token)
            .json(&json!({ "eventName": topic, "webhookUrl": url }))
            .send()
            .await;
        let (status, ok) = match res {
            Ok(r) => {
                let code = r.status().as_u16();
                let body = r.text().await.unwrap_or_default();
                let exists = code == 409 || body.to_ascii_lowercase().contains("already");
                (code, r_ok(code) || exists)
            }
            Err(_) => (0, false),
        };
        if ok {
            tracing::info!(%app, %mid, %topic, status, "merchant webhook registered");
        } else {
            tracing::warn!(%app, %mid, %topic, status, "merchant webhook registration failed");
        }
        out.push(json!({ "topic": topic, "status": status, "ok": ok }));
    }
    Ok(out)
}

fn r_ok(code: u16) -> bool {
    (200..300).contains(&code)
}

async fn sync_webhooks(State(state): State<AppState>, _: Internal, Path((app, mid)): Path<(String, String)>) -> ApiResult<Json<Value>> {
    if !ratio_common::manifest::valid_mid(&mid) {
        return Err(ApiError::BadRequest("invalid merchant id".into()));
    }
    let results = register_webhooks(&state, &app, &mid).await?;
    Ok(Json(json!({ "app": app, "mid": mid, "results": results })))
}

pub fn internal_router(state: AppState, dev_install: bool) -> Router {
    let mut r = Router::new()
        .route("/internal/installs/{app}/{mid}", get(installed))
        .route("/internal/webhooks/sync/{app}/{mid}", post(sync_webhooks));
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
    let row = read_tokens(&state, &app, &mid).await?;
    Ok(Json(json!({ "installed": row.is_some() })))
}

#[derive(Deserialize)]
pub struct DevInstallBody {
    app: String,
    mid: String,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
}

async fn dev_install_handler(State(state): State<AppState>, _: Internal, Json(b): Json<DevInstallBody>) -> ApiResult<Json<Value>> {
    state.manifest(&b.app)?;
    if !ratio_common::manifest::valid_mid(&b.mid) {
        return Err(ApiError::BadRequest("invalid merchant id".into()));
    }
    let t = TokenResponse {
        access_token: Some(b.access_token.unwrap_or_else(|| format!("dev-{}", uuid::Uuid::new_v4()))),
        refresh_token: Some(b.refresh_token.unwrap_or_default()),
        expires_in: Some(b.expires_in.unwrap_or(10 * 365 * 24 * 3600)),
        merchant_id: Some(b.mid.clone()),
        error: None,
    };
    store_tokens(&state, &b.app, &b.mid, &t).await?;
    tracing::info!(app = %b.app, mid = %b.mid, "dev install");
    Ok(Json(json!({ "mid": b.mid, "installed": true })))
}
