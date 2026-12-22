use std::time::Duration;

use axum::extract::{FromRequestParts, Path, State};
use axum::http::request::Parts;
use axum::routing::{get, post};
use axum::{Json, Router};
use ratio_common::Ticket;
use serde::Deserialize;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::policy::{self, Capability};
use crate::{db, fetch, ratio};

pub struct Caller(pub Ticket);

impl FromRequestParts<AppState> for Caller {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let token = parts
            .headers
            .get("x-ratio-ticket")
            .and_then(|v| v.to_str().ok())
            .ok_or(ApiError::Unauthorized("missing ticket"))?;
        let ticket = state.verifier.verify(token).map_err(|e| {
            tracing::warn!(error = %e, "ticket rejected");
            ApiError::Unauthorized("invalid ticket")
        })?;
        state.manifest(&ticket.app)?;
        Ok(Caller(ticket))
    }
}

pub struct Internal;

impl FromRequestParts<AppState> for Internal {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let given = parts.headers.get("x-internal-key").and_then(|v| v.to_str().ok()).unwrap_or("");
        if given.as_bytes().ct_eq(state.secrets.internal_key.as_bytes()).into() {
            Ok(Internal)
        } else {
            Err(ApiError::Unauthorized("internal key required"))
        }
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/db/{table}/{op}", post(db_op))
        .route("/v1/storefront/config", post(publish_config))
        .route("/v1/queue/enqueue", post(enqueue))
        .route("/v1/fetch", post(fetch::handle))
        .route("/v1/ratio", post(ratio::handle))
        .route("/internal/oauth/exchange", post(ratio::exchange))
        .route("/internal/installs/{app}", get(ratio::installs))
        .layer(RequestBodyLimitLayer::new(256 * 1024))
        .layer(TimeoutLayer::with_status_code(axum::http::StatusCode::GATEWAY_TIMEOUT, Duration::from_secs(15)))
        .with_state(state)
}

async fn db_op(
    State(state): State<AppState>,
    Caller(t): Caller,
    Path((table, op)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    policy::require(&t, policy::db_capability(&op))?;
    let manifest = state.manifest(&t.app)?;
    if !manifest.tables.iter().any(|x| x == &table) {
        tracing::warn!(app = %t.app, mid = %t.mid, %table, "table not in manifest");
        return Err(ApiError::Forbidden(format!("table {table} is not declared by {}", t.app)));
    }
    let pool = state.app_pool(&t.app).await?;
    let out = match op.as_str() {
        "get" => db::get(&pool, &table, &t.mid, &body).await?,
        "put" => db::put(&pool, &table, &t.mid, &body).await?,
        "list" => db::list(&pool, &table, &t.mid, &body).await?,
        "delete" => db::delete(&pool, &table, &t.mid, &body).await?,
        _ => return Err(ApiError::NotFound(format!("unknown operation {op}"))),
    };
    tracing::info!(app = %t.app, mid = %t.mid, rid = %t.rid, %table, %op, "db");
    Ok(Json(out))
}

#[derive(Deserialize)]
struct ConfigBody {
    config: Value,
}

async fn publish_config(
    State(state): State<AppState>,
    Caller(t): Caller,
    Json(body): Json<ConfigBody>,
) -> ApiResult<Json<Value>> {
    policy::require(&t, Capability::Storefront)?;
    let bytes = serde_json::to_vec(&body.config).map_err(|e| ApiError::BadRequest(e.to_string()))?;
    if bytes.len() > 64 * 1024 {
        return Err(ApiError::BadRequest("config above 64 KB".into()));
    }
    if !ratio_common::manifest::valid_mid(&t.mid) {
        return Err(ApiError::BadRequest("invalid merchant id".into()));
    }
    let dir = state.storage_dir.join(&t.app).join(&t.mid);
    tokio::fs::create_dir_all(&dir).await.map_err(anyhow::Error::from)?;
    let tmp = dir.join("config.json.tmp");
    tokio::fs::write(&tmp, &bytes).await.map_err(anyhow::Error::from)?;
    tokio::fs::rename(&tmp, dir.join("config.json")).await.map_err(anyhow::Error::from)?;
    tracing::info!(app = %t.app, mid = %t.mid, rid = %t.rid, bytes = bytes.len(), "storefront config published");
    Ok(Json(json!({ "ok": true, "path": format!("{}/{}/config.json", t.app, t.mid) })))
}

#[derive(Deserialize)]
struct EnqueueBody {
    job: String,
    #[serde(default)]
    data: Value,
}

async fn enqueue(
    State(state): State<AppState>,
    Caller(t): Caller,
    Json(body): Json<EnqueueBody>,
) -> ApiResult<Json<Value>> {
    policy::require(&t, Capability::Queue)?;
    let manifest = state.manifest(&t.app)?;
    if !manifest.jobs.contains_key(&body.job) {
        return Err(ApiError::Forbidden(format!("job {} is not declared by {}", body.job, t.app)));
    }
    let res = state
        .http
        .post(format!("{}/internal/jobs", state.gateway_url))
        .header("x-internal-key", &state.secrets.internal_key)
        .json(&json!({ "app": t.app, "mid": t.mid, "job": body.job, "data": body.data }))
        .send()
        .await
        .map_err(|e| ApiError::Unavailable(format!("job queue unreachable: {e}")))?;
    if !res.status().is_success() {
        return Err(ApiError::Upstream(format!("job queue returned {}", res.status())));
    }
    Ok(Json(json!({ "queued": true })))
}
