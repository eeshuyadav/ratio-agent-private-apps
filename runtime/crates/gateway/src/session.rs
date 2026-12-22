use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub mid: String,
    pub exp: u64,
}

pub fn verify(token: &str, key: &str, now: u64) -> Option<Claims> {
    let mut parts = token.split('.');
    let (h, p, s) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let header: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(h).ok()?).ok()?;
    if header.get("alg")?.as_str()? != "HS256" {
        return None;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).ok()?;
    mac.update(format!("{h}.{p}").as_bytes());
    mac.verify_slice(&URL_SAFE_NO_PAD.decode(s).ok()?).ok()?;
    let claims: Claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(p).ok()?).ok()?;
    if claims.exp <= now || !ratio_common::manifest::valid_mid(&claims.mid) {
        return None;
    }
    Some(claims)
}

#[derive(Debug, Deserialize)]
struct AppStoreClaims {
    iss: String,
    aud: Value,
    dest: String,
    exp: u64,
    #[serde(default)]
    nbf: Option<u64>,
    #[serde(default)]
    sub: Option<String>,
}

pub const APP_STORE_ISSUER: &str = "ratio-app-store";
const LEEWAY: u64 = 5;

pub fn verify_app_store(token: &str, client_id: &str, client_secret: &str, now: u64) -> Option<(String, Option<String>)> {
    if client_id.is_empty() || client_secret.is_empty() {
        return None;
    }
    let mut parts = token.split('.');
    let (h, p, s) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(h).ok()?).ok()?;
    if header.get("alg")?.as_str()? != "HS256" {
        return None;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(client_secret.as_bytes()).ok()?;
    mac.update(format!("{h}.{p}").as_bytes());
    mac.verify_slice(&URL_SAFE_NO_PAD.decode(s).ok()?).ok()?;
    let c: AppStoreClaims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(p).ok()?).ok()?;
    let aud_ok = match &c.aud {
        Value::String(a) => a == client_id,
        Value::Array(list) => list.iter().any(|a| a.as_str() == Some(client_id)),
        _ => false,
    };
    if c.iss != APP_STORE_ISSUER || !aud_ok || c.exp + LEEWAY <= now || c.nbf.is_some_and(|n| n > now + LEEWAY) {
        return None;
    }
    if c.exp.saturating_sub(now) > 300 || !ratio_common::manifest::valid_mid(&c.dest) {
        return None;
    }
    Some((c.dest, c.sub))
}

pub fn sign(claims: &Claims, key: &str) -> String {
    let h = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).expect("claims serialize"));
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("hmac key");
    mac.update(format!("{h}.{p}").as_bytes());
    format!("{h}.{p}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let t = sign(&Claims { mid: "abc123".into(), exp: 200 }, "k");
        assert_eq!(verify(&t, "k", 100).unwrap().mid, "abc123");
        assert!(verify(&t, "other", 100).is_none());
        assert!(verify(&t, "k", 300).is_none());
    }

    fn app_store_token(claims: &str, secret: &str) -> String {
        let h = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let p = URL_SAFE_NO_PAD.encode(claims.as_bytes());
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{h}.{p}").as_bytes());
        format!("{h}.{p}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
    }

    #[test]
    fn app_store_session_token() {
        let ok = app_store_token(r#"{"iss":"ratio-app-store","aud":"cid","dest":"mid1","sub":"u1","iat":100,"nbf":100,"exp":160,"jti":"x"}"#, "sec");
        assert_eq!(verify_app_store(&ok, "cid", "sec", 120), Some(("mid1".into(), Some("u1".into()))));
        assert!(verify_app_store(&ok, "cid", "other", 120).is_none(), "wrong secret");
        assert!(verify_app_store(&ok, "other-app", "sec", 120).is_none(), "wrong audience");
        assert!(verify_app_store(&ok, "cid", "sec", 170).is_none(), "expired");
        assert!(verify_app_store(&ok, "cid", "sec", 50).is_none(), "not yet valid");
        let iss = app_store_token(r#"{"iss":"someone","aud":"cid","dest":"mid1","exp":160}"#, "sec");
        assert!(verify_app_store(&iss, "cid", "sec", 120).is_none(), "wrong issuer");
        let long = app_store_token(r#"{"iss":"ratio-app-store","aud":"cid","dest":"mid1","exp":99999}"#, "sec");
        assert!(verify_app_store(&long, "cid", "sec", 120).is_none(), "lifetime too long");
        let arr = app_store_token(r#"{"iss":"ratio-app-store","aud":["x","cid"],"dest":"mid1","exp":160}"#, "sec");
        assert!(verify_app_store(&arr, "cid", "sec", 120).is_some(), "audience array");
    }

    #[test]
    fn rejects_alg_none() {
        let h = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
        let p = URL_SAFE_NO_PAD.encode(br#"{"mid":"x","exp":999}"#);
        assert!(verify(&format!("{h}.{p}."), "k", 1).is_none());
    }
}
