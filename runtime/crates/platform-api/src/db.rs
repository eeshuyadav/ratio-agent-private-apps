use std::collections::HashMap;

use aws_sdk_dynamodb::types::{AttributeValue, ReturnValue};
use ratio_common::manifest::{EntityDef, PLATFORM_TABLE, valid_entity, valid_field, valid_mid};
use ratio_common::{Manifest, Ticket};
use serde_json::{Map, Value, json};

use crate::dynamo::{api_error, is_conditional};
use crate::error::{ApiError, ApiResult};
use crate::keys::{self, ItemKeys, KeyError, PutCond};
use crate::ratelimit::Kind;
use crate::state::Inner;

const MAX_INCREMENT: i64 = 1_000_000_000_000;

impl From<KeyError> for ApiError {
    fn from(e: KeyError) -> Self {
        ApiError::BadRequest(e.to_string())
    }
}

pub fn op_kind(op: &str) -> Option<Kind> {
    match op {
        "get" | "query" => Some(Kind::Read),
        "put" | "delete" | "increment" => Some(Kind::Write),
        _ => None,
    }
}

pub fn resolve<'a>(manifest: &'a Manifest, entity: &str) -> ApiResult<&'a EntityDef> {
    if !valid_entity(entity) {
        return Err(ApiError::Forbidden(format!("{} is not an entity of {}", entity.chars().take(60).collect::<String>(), manifest.slug)));
    }
    manifest.entity(entity).ok_or_else(|| ApiError::Forbidden(format!("entity {entity} is not declared by {}", manifest.slug)))
}

fn now() -> i64 {
    ratio_common::ticket::now_secs() as i64
}

fn object<'a>(body: &'a Value, field: &str) -> ApiResult<&'a Map<String, Value>> {
    body.get(field).and_then(Value::as_object).ok_or_else(|| ApiError::BadRequest(format!("{field} must be an object")))
}

fn split_version(item: &Map<String, Value>) -> ApiResult<(Map<String, Value>, i64)> {
    let mut data = item.clone();
    let v = match data.remove("v") {
        None | Some(Value::Null) => 1,
        Some(v) => v.as_i64().filter(|n| (0..=1_000_000).contains(n)).ok_or_else(|| ApiError::BadRequest("v must be an integer from 0".into()))?,
    };
    Ok((data, v))
}

pub fn stored_item(entity: &str, k: &ItemKeys, data: &Map<String, Value>, v: i64, ttl: Option<i64>) -> HashMap<String, AttributeValue> {
    let mut attrs = keys::key_map(k);
    if let Some((p, s)) = &k.gsi1 {
        attrs.insert("GSI1PK".into(), AttributeValue::S(p.clone()));
        attrs.insert("GSI1SK".into(), AttributeValue::S(s.clone()));
    }
    attrs.insert("type".into(), AttributeValue::S(entity.to_owned()));
    attrs.insert("v".into(), AttributeValue::N(v.to_string()));
    if let Some(t) = ttl {
        attrs.insert("ttl".into(), AttributeValue::N(t.to_string()));
    }
    attrs.insert("data".into(), keys::to_attr(&Value::Object(data.clone())));
    attrs
}

fn data_bytes(attrs: &HashMap<String, AttributeValue>) -> i64 {
    match attrs.get("data").map(keys::from_attr) {
        Some(Value::Object(m)) => keys::item_bytes(&m) as i64,
        _ => 0,
    }
}

fn usage_key(app: &str) -> HashMap<String, AttributeValue> {
    HashMap::from([("PK".to_owned(), AttributeValue::S(format!("QUOTA#{app}"))), ("SK".to_owned(), AttributeValue::S("USAGE".into()))])
}

fn n_of(attrs: &HashMap<String, AttributeValue>, k: &str) -> i64 {
    attrs.get(k).and_then(|a| a.as_n().ok()).and_then(|n| n.parse().ok()).unwrap_or(0)
}

async fn usage(state: &Inner, app: &str) -> ApiResult<(i64, i64)> {
    let out = state
        .dynamo
        .get_item()
        .table_name(PLATFORM_TABLE)
        .set_key(Some(usage_key(app)))
        .consistent_read(true)
        .send()
        .await
        .map_err(api_error)?;
    Ok(out.item().map(|i| (n_of(i, "items"), n_of(i, "bytes"))).unwrap_or((0, 0)))
}

async fn add_usage(state: &Inner, app: &str, items: i64, bytes: i64) -> ApiResult<()> {
    if items == 0 && bytes == 0 {
        return Ok(());
    }
    state
        .dynamo
        .update_item()
        .table_name(PLATFORM_TABLE)
        .set_key(Some(usage_key(app)))
        .update_expression("ADD #i :i, #b :b SET #t = :t")
        .expression_attribute_names("#i", "items")
        .expression_attribute_names("#b", "bytes")
        .expression_attribute_names("#t", "type")
        .expression_attribute_values(":i", AttributeValue::N(items.to_string()))
        .expression_attribute_values(":b", AttributeValue::N(bytes.to_string()))
        .expression_attribute_values(":t", AttributeValue::S("QUOTA".into()))
        .send()
        .await
        .map_err(api_error)?;
    Ok(())
}

pub fn over_quota(used: (i64, i64), delta: (i64, i64), quota: crate::state::Quota) -> bool {
    (delta.0 > 0 && used.0 + delta.0 > quota.items as i64) || (delta.1 > 0 && used.1 + delta.1 > quota.bytes as i64)
}

async fn check_quota(state: &Inner, app: &str, table: &str, k: &ItemKeys, size: i64) -> ApiResult<()> {
    let quota = state.quota.for_app(app);
    let used = usage(state, app).await?;
    if !over_quota(used, (1, size), quota) {
        return Ok(());
    }
    let old = state
        .dynamo
        .get_item()
        .table_name(table)
        .set_key(Some(keys::key_map(k)))
        .consistent_read(true)
        .send()
        .await
        .map_err(api_error)?;
    let delta = match old.item() {
        Some(o) => (0, size - data_bytes(o)),
        None => (1, size),
    };
    if over_quota(used, delta, quota) {
        return Err(ApiError::QuotaExceeded(format!(
            "storage quota for {app} exceeded: {} of {} items, {} of {} bytes used",
            used.0, quota.items, used.1, quota.bytes
        )));
    }
    Ok(())
}

pub async fn handle(state: &Inner, t: &Ticket, entity: &str, op: &str, body: Value) -> ApiResult<Value> {
    let manifest = state.manifest(&t.app)?;
    let def = resolve(manifest, entity)?;
    let kind = op_kind(op).ok_or_else(|| ApiError::NotFound(format!("unknown operation {}", op.chars().take(40).collect::<String>())))?;
    if !state.limiter.allow(&t.app, kind) {
        let (what, n) = match kind {
            Kind::Read => ("reads", state.limiter.read_rps),
            Kind::Write => ("writes", state.limiter.write_rps),
        };
        return Err(ApiError::RateLimited(format!("{} is over {n} {what} a second", t.app)));
    }
    if !valid_mid(&t.mid) {
        return Err(ApiError::BadRequest("invalid merchant id".into()));
    }
    let table = manifest.table_name();
    match op {
        "get" => get(state, &table, t, entity, def, &body).await,
        "put" => put(state, &table, t, entity, def, &body).await,
        "delete" => delete(state, &table, t, entity, def, &body).await,
        "increment" => increment(state, &table, t, entity, def, &body).await,
        _ => query(state, &table, t, entity, def, &body).await,
    }
}

async fn get(state: &Inner, table: &str, t: &Ticket, entity: &str, def: &EntityDef, body: &Value) -> ApiResult<Value> {
    let k = keys::primary_keys(def, &t.mid, object(body, "keys")?)?;
    let out = state
        .dynamo
        .get_item()
        .table_name(table)
        .set_key(Some(keys::key_map(&k)))
        .consistent_read(true)
        .send()
        .await
        .map_err(api_error)?;
    let item = out.item().filter(|i| i.get("type").and_then(|a| a.as_s().ok()).map(String::as_str) == Some(entity)).map(keys::app_item);
    Ok(json!({ "item": item }))
}

async fn put(state: &Inner, table: &str, t: &Ticket, entity: &str, def: &EntityDef, body: &Value) -> ApiResult<Value> {
    let (data, v) = split_version(object(body, "item")?)?;
    let size = keys::item_bytes(&data);
    if size > keys::MAX_ITEM_BYTES {
        return Err(ApiError::TooLarge(format!("item is {size} bytes, above the {} byte cap", keys::MAX_ITEM_BYTES)));
    }
    let cond = PutCond::parse(body)?;
    let k = keys::item_keys(def, &t.mid, &data)?;
    check_quota(state, &t.app, table, &k, size as i64).await?;
    let mut req = state
        .dynamo
        .put_item()
        .table_name(table)
        .set_item(Some(stored_item(entity, &k, &data, v, keys::ttl_at(def, now()))))
        .return_values(ReturnValue::AllOld);
    if let Some(c) = keys::put_condition(cond) {
        req = req.condition_expression(c.expression);
        if !c.names.is_empty() {
            req = req.set_expression_attribute_names(Some(c.names));
        }
        if !c.values.is_empty() {
            req = req.set_expression_attribute_values(Some(c.values));
        }
    }
    match req.send().await {
        Ok(out) => {
            let delta = match out.attributes() {
                Some(old) if !old.is_empty() => (0, size as i64 - data_bytes(old)),
                _ => (1, size as i64),
            };
            add_usage(state, &t.app, delta.0, delta.1).await?;
            Ok(json!({ "ok": true }))
        }
        Err(e) if is_conditional(&e) => Ok(json!({ "ok": false })),
        Err(e) => Err(api_error(e)),
    }
}

async fn delete(state: &Inner, table: &str, t: &Ticket, entity: &str, def: &EntityDef, body: &Value) -> ApiResult<Value> {
    let k = keys::primary_keys(def, &t.mid, object(body, "keys")?)?;
    let c = keys::entity_condition(entity);
    let res = state
        .dynamo
        .delete_item()
        .table_name(table)
        .set_key(Some(keys::key_map(&k)))
        .condition_expression(c.expression)
        .set_expression_attribute_names(Some(c.names))
        .set_expression_attribute_values(Some(c.values))
        .return_values(ReturnValue::AllOld)
        .send()
        .await;
    match res {
        Ok(out) => {
            let old = out.attributes().filter(|o| !o.is_empty());
            if let Some(o) = old {
                add_usage(state, &t.app, -1, -data_bytes(o)).await?;
            }
            Ok(json!({ "deleted": old.is_some() }))
        }
        Err(e) if is_conditional(&e) => Ok(json!({ "deleted": false })),
        Err(e) => Err(api_error(e)),
    }
}

pub fn increment_args(def: &EntityDef, body: &Value) -> ApiResult<(String, i64)> {
    let field = body.get("field").and_then(Value::as_str).ok_or_else(|| ApiError::BadRequest("field is required".into()))?;
    if !valid_field(field) {
        return Err(ApiError::BadRequest(format!("invalid field {}", field.chars().take(40).collect::<String>())));
    }
    if def.key_fields().iter().any(|f| f == field) {
        return Err(ApiError::BadRequest(format!("{field} is a key field and cannot be incremented")));
    }
    let by = match body.get("by") {
        None | Some(Value::Null) => 1,
        Some(v) => v.as_i64().filter(|n| n.abs() <= MAX_INCREMENT).ok_or_else(|| ApiError::BadRequest("by must be an integer".into()))?,
    };
    Ok((field.to_owned(), by))
}

async fn increment(state: &Inner, table: &str, t: &Ticket, entity: &str, def: &EntityDef, body: &Value) -> ApiResult<Value> {
    let key_values = object(body, "keys")?;
    let (field, by) = increment_args(def, body)?;
    let k = keys::primary_keys(def, &t.mid, key_values)?;
    let ttl = keys::ttl_at(def, now());
    for _ in 0..4 {
        let e = keys::increment_update(entity, &field, by, ttl);
        let res = state
            .dynamo
            .update_item()
            .table_name(table)
            .set_key(Some(keys::key_map(&k)))
            .update_expression(e.expression)
            .condition_expression(keys::INCREMENT_CONDITION)
            .set_expression_attribute_names(Some(e.names))
            .set_expression_attribute_values(Some(e.values))
            .return_values(ReturnValue::AllNew)
            .send()
            .await;
        match res {
            Ok(out) => {
                let value = out.attributes().and_then(|a| a.get("data")).map(keys::from_attr).and_then(|d| d.get(&field).cloned());
                return Ok(json!({ "value": value }));
            }
            Err(e) if is_conditional(&e) => {}
            Err(e) => {
                if crate::dynamo::code(&e).as_deref() == Some("ValidationException") {
                    return Err(ApiError::BadRequest(format!("{field} is not a number on this item")));
                }
                return Err(api_error(e));
            }
        }
        let mut data = Map::new();
        for f in def.key_fields() {
            if let Some(v) = key_values.get(&f) {
                data.insert(f, v.clone());
            }
        }
        data.insert(field.clone(), json!(by));
        let mut full = k.clone();
        full.gsi1 = keys::gsi1_keys(def, &t.mid, &data).ok().flatten();
        let size = keys::item_bytes(&data) as i64;
        check_quota(state, &t.app, table, &full, size).await?;
        let created = state
            .dynamo
            .put_item()
            .table_name(table)
            .set_item(Some(stored_item(entity, &full, &data, 1, ttl)))
            .condition_expression("attribute_not_exists(PK)")
            .send()
            .await;
        match created {
            Ok(_) => {
                add_usage(state, &t.app, 1, size).await?;
                return Ok(json!({ "value": by }));
            }
            Err(e) if is_conditional(&e) => continue,
            Err(e) => return Err(api_error(e)),
        }
    }
    Err(ApiError::Conflict("this key holds an item of another entity".into()))
}

async fn query(state: &Inner, table: &str, t: &Ticket, entity: &str, def: &EntityDef, body: &Value) -> ApiResult<Value> {
    let spec = keys::query_spec(def, &t.mid, body)?;
    let (cond, filter) = keys::query_condition(&spec, entity);
    let out = state
        .dynamo
        .query()
        .table_name(table)
        .set_index_name(spec.index.map(str::to_owned))
        .key_condition_expression(cond.expression)
        .filter_expression(filter)
        .set_expression_attribute_names(Some(cond.names))
        .set_expression_attribute_values(Some(cond.values))
        .limit(spec.limit)
        .scan_index_forward(!spec.desc)
        .set_consistent_read(spec.index.is_none().then_some(true))
        .set_exclusive_start_key(spec.start)
        .send()
        .await
        .map_err(api_error)?;
    let items: Vec<Value> = out.items().iter().map(keys::app_item).collect();
    let next = out.last_evaluated_key().and_then(keys::encode_cursor);
    Ok(json!({ "items": items, "next": next }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Quota;

    fn manifest() -> Manifest {
        serde_json::from_value(json!({
            "slug": "demo", "name": "Demo",
            "data": { "entities": { "Stats": { "pk": "STATS", "sk": "{name}", "ttlDays": 2 }, "Rule": { "pk": "RULE#{ruleId}", "sk": "META", "gsi1pk": "RULES", "gsi1sk": "{createdAt}" } } }
        }))
        .unwrap()
    }

    #[test]
    fn entities_resolve_only_from_the_callers_manifest() {
        let m = manifest();
        assert!(resolve(&m, "Stats").is_ok());
        assert!(matches!(resolve(&m, "Settings"), Err(ApiError::Forbidden(_))));
        assert!(matches!(resolve(&m, "pa-promobar"), Err(ApiError::Forbidden(_))));
        assert!(matches!(resolve(&m, "loot`; DROP"), Err(ApiError::Forbidden(_))));
        assert_eq!(m.table_name(), "pa-demo");
    }

    #[test]
    fn scan_is_not_an_operation() {
        assert_eq!(op_kind("get"), Some(Kind::Read));
        assert_eq!(op_kind("query"), Some(Kind::Read));
        assert_eq!(op_kind("increment"), Some(Kind::Write));
        assert_eq!(op_kind("scan"), None);
        assert_eq!(op_kind("batchGet"), None);
    }

    #[test]
    fn stored_items_use_the_fixed_attributes() {
        let m = manifest();
        let def = m.entity("Rule").unwrap();
        let data = json!({"ruleId": "r1", "createdAt": "2026", "on": true}).as_object().unwrap().clone();
        let k = keys::item_keys(def, "m1", &data).unwrap();
        let attrs = stored_item("Rule", &k, &data, 2, Some(10));
        let mut names: Vec<&str> = attrs.keys().map(String::as_str).collect();
        names.sort();
        assert_eq!(names, ["GSI1PK", "GSI1SK", "PK", "SK", "data", "ttl", "type", "v"]);
        assert_eq!(attrs["PK"], AttributeValue::S("M#m1#RULE#r1".into()));
        assert_eq!(attrs["GSI1PK"], AttributeValue::S("M#m1#RULES".into()));
        assert_eq!(keys::app_item(&attrs), json!({"ruleId": "r1", "createdAt": "2026", "on": true, "v": 2}));
    }

    #[test]
    fn versions_split_from_data() {
        let (d, v) = split_version(json!({"a": 1, "v": 3}).as_object().unwrap()).unwrap();
        assert_eq!((d, v), (json!({"a": 1}).as_object().unwrap().clone(), 3));
        assert_eq!(split_version(json!({"a": 1}).as_object().unwrap()).unwrap().1, 1);
        assert!(split_version(json!({"v": "x"}).as_object().unwrap()).is_err());
    }

    #[test]
    fn increment_requests() {
        let m = manifest();
        let stats = m.entity("Stats").unwrap();
        assert_eq!(increment_args(stats, &json!({"field": "count"})).unwrap(), ("count".into(), 1));
        assert_eq!(increment_args(stats, &json!({"field": "count", "by": -4})).unwrap(), ("count".into(), -4));
        assert!(increment_args(stats, &json!({"field": "name"})).is_err(), "key field");
        assert!(increment_args(stats, &json!({"field": "v"})).is_err());
        assert!(increment_args(stats, &json!({"field": "count", "by": 1.5})).is_err());
        assert!(increment_args(stats, &json!({"field": "a.b"})).is_err());
    }

    #[test]
    fn quota_math() {
        let q = Quota { items: 10, bytes: 1000 };
        assert!(!over_quota((9, 0), (1, 10), q));
        assert!(over_quota((10, 0), (1, 10), q));
        assert!(!over_quota((10, 900), (0, 50), q), "replacing at the item cap is fine");
        assert!(over_quota((5, 990), (0, 50), q));
        assert!(!over_quota((10, 1000), (-1, -100), q), "deletes always pass");
    }
}
