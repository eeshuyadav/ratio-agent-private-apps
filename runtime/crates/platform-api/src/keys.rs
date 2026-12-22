use std::collections::HashMap;

use aws_sdk_dynamodb::types::AttributeValue;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ratio_common::manifest::{EntityDef, Part, parse_template};
use serde_json::{Map, Number, Value};

pub const MAX_ITEM_BYTES: usize = 64 * 1024;
pub const MAX_LIMIT: u64 = 100;
pub const DEFAULT_LIMIT: u64 = 50;
pub const GSI1: &str = "GSI1";

#[derive(Debug, PartialEq, Eq)]
pub enum KeyError {
    Missing(String),
    Invalid(String),
}

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KeyError::Missing(field) => write!(f, "key field {field} is required"),
            KeyError::Invalid(msg) => write!(f, "{msg}"),
        }
    }
}

pub fn merchant_prefix(mid: &str) -> String {
    format!("M#{mid}#")
}

pub fn valid_key_value(s: &str) -> bool {
    (1..=128).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.:@+=".contains(&c))
}

fn value_text(field: &str, v: &Value) -> Result<String, KeyError> {
    let text = match v {
        Value::String(s) => s.clone(),
        Value::Number(n) if n.is_i64() || n.is_u64() => n.to_string(),
        Value::Null => return Err(KeyError::Missing(field.to_owned())),
        _ => return Err(KeyError::Invalid(format!("key field {field} must be a string or an integer"))),
    };
    if !valid_key_value(&text) {
        return Err(KeyError::Invalid(format!("key field {field} must be 1 to 128 letters, digits or _-.:@+=")));
    }
    Ok(text)
}

pub fn render(parts: &[Part], values: &Map<String, Value>) -> Result<String, KeyError> {
    let mut out = String::new();
    for p in parts {
        match p {
            Part::Lit(l) => out.push_str(l),
            Part::Field(f) => out.push_str(&value_text(f, values.get(f).ok_or_else(|| KeyError::Missing(f.clone()))?)?),
        }
    }
    Ok(out)
}

fn render_template(t: &str, values: &Map<String, Value>) -> Result<String, KeyError> {
    let parts = parse_template(t).map_err(|e| KeyError::Invalid(e.to_string()))?;
    render(&parts, values)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ItemKeys {
    pub pk: String,
    pub sk: String,
    pub gsi1: Option<(String, String)>,
}

pub fn primary_keys(def: &EntityDef, mid: &str, values: &Map<String, Value>) -> Result<ItemKeys, KeyError> {
    Ok(ItemKeys {
        pk: format!("{}{}", merchant_prefix(mid), render_template(&def.pk, values)?),
        sk: render_template(&def.sk, values)?,
        gsi1: None,
    })
}

pub fn gsi1_keys(def: &EntityDef, mid: &str, values: &Map<String, Value>) -> Result<Option<(String, String)>, KeyError> {
    match (&def.gsi1pk, &def.gsi1sk) {
        (Some(p), Some(s)) => Ok(Some((format!("{}{}", merchant_prefix(mid), render_template(p, values)?), render_template(s, values)?))),
        _ => Ok(None),
    }
}

pub fn item_keys(def: &EntityDef, mid: &str, values: &Map<String, Value>) -> Result<ItemKeys, KeyError> {
    let mut k = primary_keys(def, mid, values)?;
    k.gsi1 = gsi1_keys(def, mid, values)?;
    Ok(k)
}

pub fn key_map(k: &ItemKeys) -> HashMap<String, AttributeValue> {
    HashMap::from([("PK".to_owned(), AttributeValue::S(k.pk.clone())), ("SK".to_owned(), AttributeValue::S(k.sk.clone()))])
}

pub fn to_attr(v: &Value) -> AttributeValue {
    match v {
        Value::Null => AttributeValue::Null(true),
        Value::Bool(b) => AttributeValue::Bool(*b),
        Value::Number(n) => AttributeValue::N(n.to_string()),
        Value::String(s) => AttributeValue::S(s.clone()),
        Value::Array(a) => AttributeValue::L(a.iter().map(to_attr).collect()),
        Value::Object(o) => AttributeValue::M(o.iter().map(|(k, v)| (k.clone(), to_attr(v))).collect()),
    }
}

pub fn number(s: &str) -> Value {
    if let Ok(i) = s.parse::<i64>() {
        return Value::Number(i.into());
    }
    s.parse::<f64>().ok().and_then(Number::from_f64).map(Value::Number).unwrap_or_else(|| Value::String(s.to_owned()))
}

pub fn from_attr(a: &AttributeValue) -> Value {
    match a {
        AttributeValue::Null(_) => Value::Null,
        AttributeValue::Bool(b) => Value::Bool(*b),
        AttributeValue::N(n) => number(n),
        AttributeValue::S(s) => Value::String(s.clone()),
        AttributeValue::L(l) => Value::Array(l.iter().map(from_attr).collect()),
        AttributeValue::M(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), from_attr(v))).collect()),
        _ => Value::Null,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PutCond {
    Always,
    IfNotExists,
    IfVersion(i64),
}

impl PutCond {
    pub fn parse(body: &Value) -> Result<Self, KeyError> {
        let opts = body.get("if").or_else(|| body.get("condition")).filter(|v| !v.is_null());
        let Some(o) = opts else { return Ok(PutCond::Always) };
        if o.get("ifNotExists").or_else(|| o.get("notExists")) == Some(&Value::Bool(true)) {
            return Ok(PutCond::IfNotExists);
        }
        if let Some(v) = o.get("ifVersion").or_else(|| o.get("version")) {
            return v.as_i64().map(PutCond::IfVersion).ok_or_else(|| KeyError::Invalid("ifVersion must be an integer".into()));
        }
        Err(KeyError::Invalid("condition must be { ifNotExists: true } or { ifVersion: n }".into()))
    }
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Expr {
    pub expression: String,
    pub names: HashMap<String, String>,
    pub values: HashMap<String, AttributeValue>,
}

pub fn put_condition(c: PutCond) -> Option<Expr> {
    match c {
        PutCond::Always => None,
        PutCond::IfNotExists => Some(Expr { expression: "attribute_not_exists(PK)".into(), ..Default::default() }),
        PutCond::IfVersion(n) => Some(Expr {
            expression: "attribute_exists(PK) AND #v = :expected".into(),
            names: HashMap::from([("#v".into(), "v".into())]),
            values: HashMap::from([(":expected".into(), AttributeValue::N(n.to_string()))]),
        }),
    }
}

pub fn entity_condition(entity: &str) -> Expr {
    Expr {
        expression: "#type = :type".into(),
        names: HashMap::from([("#type".into(), "type".into())]),
        values: HashMap::from([(":type".into(), AttributeValue::S(entity.to_owned()))]),
    }
}

pub fn increment_update(entity: &str, field: &str, by: i64, ttl: Option<i64>) -> Expr {
    let mut e = Expr {
        expression: "SET #d.#f = if_not_exists(#d.#f, :zero) + :by".into(),
        names: HashMap::from([("#d".into(), "data".into()), ("#f".into(), field.to_owned()), ("#type".into(), "type".into())]),
        values: HashMap::from([
            (":zero".into(), AttributeValue::N("0".into())),
            (":by".into(), AttributeValue::N(by.to_string())),
            (":type".into(), AttributeValue::S(entity.to_owned())),
        ]),
    };
    if let Some(t) = ttl {
        e.expression.push_str(", #ttl = :ttl");
        e.names.insert("#ttl".into(), "ttl".into());
        e.values.insert(":ttl".into(), AttributeValue::N(t.to_string()));
    }
    e
}

pub const INCREMENT_CONDITION: &str = "attribute_exists(PK) AND #type = :type";

pub fn ttl_at(def: &EntityDef, now: i64) -> Option<i64> {
    def.ttl_days.map(|d| now + i64::from(d) * 86_400)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SkCond {
    None,
    Prefix(String),
    Between(String, String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuerySpec {
    pub index: Option<&'static str>,
    pub partition: String,
    pub sk: SkCond,
    pub limit: i32,
    pub desc: bool,
    pub start: Option<HashMap<String, AttributeValue>>,
}

fn sk_text(v: &Value, what: &str) -> Result<String, KeyError> {
    let s = v.as_str().ok_or_else(|| KeyError::Invalid(format!("{what} must be a string")))?;
    if s.len() > 300 || !s.bytes().all(|c| c.is_ascii_alphanumeric() || b"#_-.:@+=".contains(&c)) {
        return Err(KeyError::Invalid(format!("{what} may only use letters, digits and #_-.:@+=")));
    }
    Ok(s.to_owned())
}

pub fn query_spec(def: &EntityDef, mid: &str, body: &Value) -> Result<QuerySpec, KeyError> {
    let empty = Map::new();
    let keys = body.get("keys").or_else(|| body.get("pk")).and_then(Value::as_object).unwrap_or(&empty);
    let index = match body.get("index").and_then(Value::as_str) {
        None => None,
        Some(GSI1) => Some(GSI1),
        Some(other) => return Err(KeyError::Invalid(format!("unknown index {other}"))),
    };
    let partition = match index {
        None => format!("{}{}", merchant_prefix(mid), render_template(&def.pk, keys)?),
        Some(_) => {
            let t = def.gsi1pk.as_ref().ok_or_else(|| KeyError::Invalid("this entity has no GSI1".into()))?;
            format!("{}{}", merchant_prefix(mid), render_template(t, keys)?)
        }
    };
    let sk = match (body.get("skPrefix").filter(|v| !v.is_null()), body.get("skBetween").filter(|v| !v.is_null())) {
        (Some(_), Some(_)) => return Err(KeyError::Invalid("use skPrefix or skBetween, not both".into())),
        (Some(p), None) => SkCond::Prefix(sk_text(p, "skPrefix")?),
        (None, Some(Value::Array(r))) if r.len() == 2 => SkCond::Between(sk_text(&r[0], "skBetween")?, sk_text(&r[1], "skBetween")?),
        (None, Some(_)) => return Err(KeyError::Invalid("skBetween must be [from, to]".into())),
        (None, None) => SkCond::None,
    };
    let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT) as i32;
    let desc = body.get("desc").and_then(Value::as_bool).unwrap_or(false);
    let start = match body.get("after").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        None => None,
        Some(c) => Some(decode_cursor(c, mid, index, &partition)?),
    };
    Ok(QuerySpec { index, partition, sk, limit, desc, start })
}

pub fn query_condition(spec: &QuerySpec, entity: &str) -> (Expr, String) {
    let (pk_attr, sk_attr) = if spec.index.is_some() { ("GSI1PK", "GSI1SK") } else { ("PK", "SK") };
    let mut e = Expr {
        expression: "#pk = :pk".into(),
        names: HashMap::from([("#pk".into(), pk_attr.into())]),
        values: HashMap::from([(":pk".into(), AttributeValue::S(spec.partition.clone()))]),
    };
    match &spec.sk {
        SkCond::None => {}
        SkCond::Prefix(p) => {
            e.expression.push_str(" AND begins_with(#sk, :skp)");
            e.names.insert("#sk".into(), sk_attr.into());
            e.values.insert(":skp".into(), AttributeValue::S(p.clone()));
        }
        SkCond::Between(a, b) => {
            e.expression.push_str(" AND #sk BETWEEN :ska AND :skb");
            e.names.insert("#sk".into(), sk_attr.into());
            e.values.insert(":ska".into(), AttributeValue::S(a.clone()));
            e.values.insert(":skb".into(), AttributeValue::S(b.clone()));
        }
    }
    let filter = entity_condition(entity);
    e.names.extend(filter.names);
    e.values.extend(filter.values);
    (e, filter.expression)
}

pub fn encode_cursor(lek: &HashMap<String, AttributeValue>) -> Option<String> {
    let mut m = Map::new();
    for (k, v) in lek {
        m.insert(k.clone(), Value::String(v.as_s().ok()?.clone()));
    }
    Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&m).ok()?))
}

pub fn decode_cursor(c: &str, mid: &str, index: Option<&str>, partition: &str) -> Result<HashMap<String, AttributeValue>, KeyError> {
    let bad = || KeyError::Invalid("invalid cursor".into());
    if c.len() > 2048 {
        return Err(bad());
    }
    let raw = URL_SAFE_NO_PAD.decode(c).map_err(|_| bad())?;
    let m: Map<String, Value> = serde_json::from_slice(&raw).map_err(|_| bad())?;
    let expected: &[&str] = if index.is_some() { &["GSI1PK", "GSI1SK", "PK", "SK"] } else { &["PK", "SK"] };
    if m.len() != expected.len() || !expected.iter().all(|k| m.get(*k).is_some_and(Value::is_string)) {
        return Err(bad());
    }
    let s = |k: &str| m[k].as_str().unwrap_or_default().to_owned();
    let prefix = merchant_prefix(mid);
    if !s("PK").starts_with(&prefix) {
        return Err(bad());
    }
    let part_attr = if index.is_some() { "GSI1PK" } else { "PK" };
    if s(part_attr) != partition {
        return Err(bad());
    }
    Ok(expected.iter().map(|k| ((*k).to_owned(), AttributeValue::S(s(k)))).collect())
}

pub fn item_bytes(data: &Map<String, Value>) -> usize {
    serde_json::to_vec(data).map(|v| v.len()).unwrap_or(usize::MAX)
}

pub fn app_item(attrs: &HashMap<String, AttributeValue>) -> Value {
    let mut out = match attrs.get("data").map(from_attr) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let v = attrs.get("v").and_then(|a| a.as_n().ok()).and_then(|n| n.parse::<i64>().ok()).unwrap_or(1);
    out.insert("v".into(), Value::Number(v.into()));
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn def(j: Value) -> EntityDef {
        serde_json::from_value(j).unwrap()
    }

    fn obj(j: Value) -> Map<String, Value> {
        j.as_object().unwrap().clone()
    }

    #[test]
    fn keys_carry_the_merchant_prefix() {
        let d = def(json!({"pk": "RULE#{ruleId}", "sk": "META", "gsi1pk": "RULES", "gsi1sk": "{createdAt}"}));
        let k = item_keys(&d, "midA", &obj(json!({"ruleId": "r1", "createdAt": "2026-12-23T10:00:00Z"}))).unwrap();
        assert_eq!(k.pk, "M#midA#RULE#r1");
        assert_eq!(k.sk, "META");
        assert_eq!(k.gsi1, Some(("M#midA#RULES".into(), "2026-12-23T10:00:00Z".into())));
        let b = item_keys(&d, "midB", &obj(json!({"ruleId": "r1", "createdAt": "x"}))).unwrap();
        assert_ne!(k.pk, b.pk);
    }

    #[test]
    fn values_cannot_forge_a_prefix_or_break_out() {
        let d = def(json!({"pk": "RULE#{ruleId}", "sk": "META"}));
        for bad in ["a#b", "M#midB#RULE", "", "a b", "../x", "x\u{0}"] {
            assert!(primary_keys(&d, "midA", &obj(json!({"ruleId": bad}))).is_err(), "{bad:?}");
        }
        assert_eq!(primary_keys(&d, "midA", &obj(json!({}))).unwrap_err(), KeyError::Missing("ruleId".into()));
        assert!(primary_keys(&d, "midA", &obj(json!({"ruleId": 1.5}))).is_err());
        assert_eq!(primary_keys(&d, "midA", &obj(json!({"ruleId": 42}))).unwrap().pk, "M#midA#RULE#42");
        assert!(primary_keys(&d, "midA", &obj(json!({"ruleId": {"a": 1}}))).is_err());
    }

    #[test]
    fn literal_only_templates_need_no_keys() {
        let d = def(json!({"pk": "SETTINGS", "sk": "MAIN"}));
        let k = item_keys(&d, "m1", &Map::new()).unwrap();
        assert_eq!((k.pk.as_str(), k.sk.as_str(), k.gsi1), ("M#m1#SETTINGS", "MAIN", None));
    }

    #[test]
    fn put_conditions() {
        assert_eq!(PutCond::parse(&json!({})).unwrap(), PutCond::Always);
        assert_eq!(PutCond::parse(&json!({"if": {"ifNotExists": true}})).unwrap(), PutCond::IfNotExists);
        assert_eq!(PutCond::parse(&json!({"if": {"ifVersion": 3}})).unwrap(), PutCond::IfVersion(3));
        assert!(PutCond::parse(&json!({"if": {"ifVersion": "3"}})).is_err());
        assert!(PutCond::parse(&json!({"if": {"other": 1}})).is_err());
        assert!(put_condition(PutCond::Always).is_none());
        assert_eq!(put_condition(PutCond::IfNotExists).unwrap().expression, "attribute_not_exists(PK)");
        let v = put_condition(PutCond::IfVersion(3)).unwrap();
        assert_eq!(v.expression, "attribute_exists(PK) AND #v = :expected");
        assert_eq!(v.names["#v"], "v");
        assert_eq!(v.values[":expected"], AttributeValue::N("3".into()));
    }

    #[test]
    fn increment_expression() {
        let e = increment_update("Stats", "count", 5, None);
        assert_eq!(e.expression, "SET #d.#f = if_not_exists(#d.#f, :zero) + :by");
        assert_eq!(e.names["#d"], "data");
        assert_eq!(e.names["#f"], "count");
        assert_eq!(e.values[":by"], AttributeValue::N("5".into()));
        assert_eq!(e.values[":type"], AttributeValue::S("Stats".into()));
        let t = increment_update("Stats", "count", -1, Some(99));
        assert!(t.expression.ends_with(", #ttl = :ttl"));
        assert_eq!(t.values[":ttl"], AttributeValue::N("99".into()));
        assert_eq!(INCREMENT_CONDITION, "attribute_exists(PK) AND #type = :type");
    }

    #[test]
    fn query_specs() {
        let d = def(json!({"pk": "RULE#{ruleId}", "sk": "HIT#{ts}", "gsi1pk": "DAY#{day}", "gsi1sk": "{ts}"}));
        let s = query_spec(&d, "m1", &json!({"keys": {"ruleId": "r1"}, "skPrefix": "HIT#2026", "limit": 1000, "desc": true})).unwrap();
        assert_eq!(s.partition, "M#m1#RULE#r1");
        assert_eq!(s.sk, SkCond::Prefix("HIT#2026".into()));
        assert_eq!((s.limit, s.desc, s.index), (100, true, None));
        let (e, filter) = query_condition(&s, "Hit");
        assert_eq!(e.expression, "#pk = :pk AND begins_with(#sk, :skp)");
        assert_eq!(e.names["#pk"], "PK");
        assert_eq!(filter, "#type = :type");
        let g = query_spec(&d, "m1", &json!({"index": "GSI1", "keys": {"day": "2026-12-23"}, "skBetween": ["a", "b"]})).unwrap();
        assert_eq!(g.partition, "M#m1#DAY#2026-12-23");
        let (e, _) = query_condition(&g, "Hit");
        assert_eq!(e.expression, "#pk = :pk AND #sk BETWEEN :ska AND :skb");
        assert_eq!(e.names["#pk"], "GSI1PK");
        assert!(query_spec(&d, "m1", &json!({"index": "GSI2", "keys": {}})).is_err());
        assert!(query_spec(&d, "m1", &json!({"keys": {}})).is_err());
        assert!(query_spec(&d, "m1", &json!({"keys": {"ruleId": "r1"}, "skPrefix": "a", "skBetween": ["a", "b"]})).is_err());
        assert_eq!(query_spec(&d, "m1", &json!({"keys": {"ruleId": "r1"}})).unwrap().limit, 50);
    }

    #[test]
    fn cursors_stay_inside_the_merchant_partition() {
        let lek = HashMap::from([("PK".to_owned(), AttributeValue::S("M#m1#RULE#r1".into())), ("SK".to_owned(), AttributeValue::S("HIT#5".into()))]);
        let c = encode_cursor(&lek).unwrap();
        assert_eq!(decode_cursor(&c, "m1", None, "M#m1#RULE#r1").unwrap(), lek);
        assert!(decode_cursor(&c, "m2", None, "M#m2#RULE#r1").is_err());
        assert!(decode_cursor(&c, "m1", None, "M#m1#RULE#r2").is_err());
        let forged = URL_SAFE_NO_PAD.encode(br#"{"PK":"M#m2#RULE#r1","SK":"x"}"#);
        assert!(decode_cursor(&forged, "m1", None, "M#m1#RULE#r1").is_err());
        let extra = URL_SAFE_NO_PAD.encode(br#"{"PK":"M#m1#RULE#r1","SK":"x","GSI1PK":"y"}"#);
        assert!(decode_cursor(&extra, "m1", None, "M#m1#RULE#r1").is_err());
        assert!(decode_cursor("!!", "m1", None, "M#m1#RULE#r1").is_err());
    }

    #[test]
    fn attribute_round_trip() {
        let v = json!({"a": 1, "b": 1.5, "c": "x", "d": [true, null], "e": {"f": -3}});
        assert_eq!(from_attr(&to_attr(&v)), v);
        let mut attrs = HashMap::from([("data".to_owned(), to_attr(&json!({"text": "hi"})))]);
        assert_eq!(app_item(&attrs), json!({"text": "hi", "v": 1}));
        attrs.insert("v".into(), AttributeValue::N("4".into()));
        assert_eq!(app_item(&attrs)["v"], 4);
    }

    #[test]
    fn ttl_from_days() {
        assert_eq!(ttl_at(&def(json!({"pk": "A", "sk": "B", "ttlDays": 7})), 1000), Some(1000 + 7 * 86_400));
        assert_eq!(ttl_at(&def(json!({"pk": "A", "sk": "B"})), 1000), None);
    }
}
