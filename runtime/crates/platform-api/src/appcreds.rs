use std::collections::HashMap;

use axum::extract::{Path, State};
use axum::Json;
use aws_sdk_dynamodb::Client;
use aws_sdk_dynamodb::types::AttributeValue;
use ratio_common::manifest::{PLATFORM_TABLE, valid_slug};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::crypto::TokenCipher;
use crate::dynamo::api_error;
use crate::error::{ApiError, ApiResult};
use crate::routes::Internal;
use crate::state::AppState;

#[derive(Clone, PartialEq, Eq)]
pub struct AppCreds {
    pub client_id: String,
    pub client_secret: String,
}

impl std::fmt::Debug for AppCreds {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppCreds").field("client_id", &self.client_id).finish_non_exhaustive()
    }
}

pub fn aad(slug: &str) -> String {
    format!("appcred|{slug}")
}

pub fn key(slug: &str) -> HashMap<String, AttributeValue> {
    HashMap::from([("PK".to_owned(), AttributeValue::S(format!("APPCRED#{slug}"))), ("SK".to_owned(), AttributeValue::S("CRED".into()))])
}

pub fn item(cipher: &TokenCipher, slug: &str, creds: &AppCreds) -> anyhow::Result<HashMap<String, AttributeValue>> {
    let mut item = key(slug);
    item.insert("type".into(), AttributeValue::S("APPCRED".into()));
    item.insert("client_id".into(), AttributeValue::S(creds.client_id.clone()));
    item.insert("client_secret".into(), AttributeValue::S(cipher.seal(&creds.client_secret, &aad(slug))?));
    item.insert("updated_at".into(), AttributeValue::N((ratio_common::ticket::now_secs()).to_string()));
    Ok(item)
}

pub fn from_item(cipher: &TokenCipher, slug: &str, item: &HashMap<String, AttributeValue>) -> anyhow::Result<AppCreds> {
    let s = |k: &str| item.get(k).and_then(|a| a.as_s().ok()).cloned().ok_or_else(|| anyhow::anyhow!("credential row for {slug} has no {k}"));
    Ok(AppCreds { client_id: s("client_id")?, client_secret: cipher.open(&s("client_secret")?, &aad(slug))? })
}

pub async fn store(dynamo: &Client, cipher: &TokenCipher, slug: &str, creds: &AppCreds) -> ApiResult<()> {
    dynamo.put_item().table_name(PLATFORM_TABLE).set_item(Some(item(cipher, slug, creds)?)).send().await.map_err(api_error)?;
    Ok(())
}

pub async fn load(dynamo: &Client, cipher: &TokenCipher, slug: &str) -> ApiResult<Option<AppCreds>> {
    let out = dynamo.get_item().table_name(PLATFORM_TABLE).set_key(Some(key(slug))).consistent_read(true).send().await.map_err(api_error)?;
    match out.item() {
        Some(i) => Ok(Some(from_item(cipher, slug, i)?)),
        None => Ok(None),
    }
}

fn check_slug(slug: &str) -> ApiResult<()> {
    if valid_slug(slug) { Ok(()) } else { Err(ApiError::BadRequest("invalid app slug".into())) }
}

#[derive(Deserialize)]
pub struct PutBody {
    client_id: String,
    client_secret: String,
}

pub async fn put(State(state): State<AppState>, _: Internal, Path(slug): Path<String>, Json(b): Json<PutBody>) -> ApiResult<Json<Value>> {
    check_slug(&slug)?;
    let ok = |s: &str| !s.trim().is_empty() && s.len() <= 512 && !s.contains(['\n', '\r']);
    if !ok(&b.client_id) || !ok(&b.client_secret) {
        return Err(ApiError::BadRequest("client_id and client_secret must be non empty single line strings".into()));
    }
    store(&state.dynamo, &state.cipher, &slug, &AppCreds { client_id: b.client_id, client_secret: b.client_secret }).await?;
    tracing::info!(app = %slug, "app credentials stored");
    Ok(Json(json!({ "ok": true, "app": slug })))
}

pub async fn get(State(state): State<AppState>, _: Internal, Path(slug): Path<String>) -> ApiResult<Json<Value>> {
    check_slug(&slug)?;
    let creds = load(&state.dynamo, &state.cipher, &slug).await?.ok_or_else(|| ApiError::NotFound(format!("no credentials stored for app {slug}")))?;
    Ok(Json(json!({ "client_id": creds.client_id, "client_secret": creds.client_secret })))
}

#[cfg(test)]
mod tests {
    use base64::Engine;

    use super::*;

    fn cipher() -> TokenCipher {
        TokenCipher::from_b64(&base64::engine::general_purpose::STANDARD.encode([9u8; 32])).unwrap()
    }

    #[test]
    fn round_trip_is_encrypted_at_rest_and_bound_to_the_slug() {
        let c = cipher();
        let creds = AppCreds { client_id: "cid-1".into(), client_secret: "very-secret-value-xyz".into() };
        let row = item(&c, "promobar", &creds).unwrap();
        let raw = format!("{row:?}");
        assert!(!raw.contains("very-secret-value-xyz"), "raw item holds the plain secret");
        assert_eq!(row["PK"], AttributeValue::S("APPCRED#promobar".into()));
        assert_eq!(row["SK"], AttributeValue::S("CRED".into()));
        assert_eq!(from_item(&c, "promobar", &row).unwrap(), creds);
        assert!(from_item(&c, "other", &row).is_err(), "a row copied to another slug does not decrypt");
        let wrong = TokenCipher::from_b64(&base64::engine::general_purpose::STANDARD.encode([1u8; 32])).unwrap();
        assert!(from_item(&wrong, "promobar", &row).is_err());
        assert!(!format!("{creds:?}").contains("very-secret"));
    }
}
