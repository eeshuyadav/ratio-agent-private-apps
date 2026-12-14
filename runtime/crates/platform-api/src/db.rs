use serde_json::{Value, json};
use sqlx::Row;
use sqlx::mysql::MySqlPool;

use crate::error::{ApiError, ApiResult};

const MAX_DOC_BYTES: usize = 64 * 1024;

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
}

fn id_of(body: &Value) -> ApiResult<String> {
    let id = body.get("id").and_then(Value::as_str).ok_or_else(|| ApiError::BadRequest("id is required".into()))?;
    if !valid_id(id) {
        return Err(ApiError::BadRequest("id must be 1 to 64 letters, digits or -_.:".into()));
    }
    Ok(id.to_owned())
}

pub async fn get(pool: &MySqlPool, table: &str, mid: &str, body: &Value) -> ApiResult<Value> {
    let id = id_of(body)?;
    let row = sqlx::query(&format!("SELECT data FROM `{table}` WHERE merchant_id = ? AND id = ?"))
        .bind(mid)
        .bind(&id)
        .fetch_optional(pool)
        .await?;
    let item = match row {
        Some(r) => Some(r.try_get::<Value, _>("data")?),
        None => None,
    };
    Ok(json!({ "item": item }))
}

pub async fn put(pool: &MySqlPool, table: &str, mid: &str, body: &Value) -> ApiResult<Value> {
    let id = match body.get("id") {
        Some(Value::Null) | None => uuid::Uuid::new_v4().to_string(),
        Some(_) => id_of(body)?,
    };
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    if !data.is_object() {
        return Err(ApiError::BadRequest("data must be a JSON object".into()));
    }
    if serde_json::to_vec(&data).map(|v| v.len()).unwrap_or(usize::MAX) > MAX_DOC_BYTES {
        return Err(ApiError::BadRequest("document above 64 KB".into()));
    }
    sqlx::query(&format!(
        "INSERT INTO `{table}` (merchant_id, id, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data)"
    ))
    .bind(mid)
    .bind(&id)
    .bind(&data)
    .execute(pool)
    .await?;
    Ok(json!({ "id": id }))
}

pub async fn list(pool: &MySqlPool, table: &str, mid: &str, body: &Value) -> ApiResult<Value> {
    let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 100) as i64;
    let after = body.get("after").and_then(Value::as_str).unwrap_or("");
    if !after.is_empty() && !valid_id(after) {
        return Err(ApiError::BadRequest("invalid cursor".into()));
    }
    let rows = sqlx::query(&format!(
        "SELECT id, data FROM `{table}` WHERE merchant_id = ? AND id > ? ORDER BY id LIMIT ?"
    ))
    .bind(mid)
    .bind(after)
    .bind(limit + 1)
    .fetch_all(pool)
    .await?;
    let mut items = Vec::new();
    for r in rows.iter().take(limit as usize) {
        items.push(json!({ "id": r.try_get::<String, _>("id")?, "data": r.try_get::<Value, _>("data")? }));
    }
    let next = if rows.len() as i64 > limit { items.last().and_then(|i| i["id"].as_str()).map(str::to_owned) } else { None };
    Ok(json!({ "items": items, "next": next }))
}

pub async fn delete(pool: &MySqlPool, table: &str, mid: &str, body: &Value) -> ApiResult<Value> {
    let id = id_of(body)?;
    let res = sqlx::query(&format!("DELETE FROM `{table}` WHERE merchant_id = ? AND id = ?"))
        .bind(mid)
        .bind(&id)
        .execute(pool)
        .await?;
    Ok(json!({ "deleted": res.rows_affected() > 0 }))
}

#[cfg(test)]
mod tests {
    use super::valid_id;

    #[test]
    fn ids() {
        assert!(valid_id("main"));
        assert!(valid_id("a-b_c.d:e"));
        assert!(!valid_id(""));
        assert!(!valid_id("x' OR 1=1"));
    }
}
