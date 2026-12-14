use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};

pub const MAX_TTL_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Ticket {
    pub app: String,
    pub mid: String,
    pub rid: String,
    pub exp: u64,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TicketError {
    #[error("malformed ticket")]
    Malformed,
    #[error("bad signature")]
    BadSignature,
    #[error("ticket expired")]
    Expired,
    #[error("ticket lifetime too long")]
    TooLong,
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub struct TicketSigner {
    key: SigningKey,
}

impl TicketSigner {
    pub fn from_seed_b64(seed: &str) -> anyhow::Result<Self> {
        let raw = base64::engine::general_purpose::STANDARD.decode(seed.trim())?;
        let bytes: [u8; 32] = raw.try_into().map_err(|_| anyhow::anyhow!("signing seed must be 32 bytes"))?;
        Ok(Self { key: SigningKey::from_bytes(&bytes) })
    }

    pub fn generate() -> (Self, String, String) {
        let key = SigningKey::generate(&mut rand::rngs::OsRng);
        let seed = base64::engine::general_purpose::STANDARD.encode(key.to_bytes());
        let public = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
        (Self { key }, seed, public)
    }

    pub fn mint(&self, app: &str, mid: &str, rid: &str, ttl_secs: u64) -> String {
        let ticket = Ticket {
            app: app.to_owned(),
            mid: mid.to_owned(),
            rid: rid.to_owned(),
            exp: now_secs() + ttl_secs.min(MAX_TTL_SECS),
        };
        let payload = serde_json::to_vec(&ticket).expect("ticket serializes");
        let body = URL_SAFE_NO_PAD.encode(payload);
        let sig = self.key.sign(body.as_bytes());
        format!("{body}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }
}

pub struct TicketVerifier {
    key: VerifyingKey,
}

impl TicketVerifier {
    pub fn from_public_b64(public: &str) -> anyhow::Result<Self> {
        let raw = base64::engine::general_purpose::STANDARD.decode(public.trim())?;
        let bytes: [u8; 32] = raw.try_into().map_err(|_| anyhow::anyhow!("public key must be 32 bytes"))?;
        Ok(Self { key: VerifyingKey::from_bytes(&bytes)? })
    }

    pub fn verify(&self, token: &str) -> Result<Ticket, TicketError> {
        self.verify_at(token, now_secs())
    }

    pub fn verify_at(&self, token: &str, now: u64) -> Result<Ticket, TicketError> {
        let (body, sig) = token.split_once('.').ok_or(TicketError::Malformed)?;
        let sig_bytes = URL_SAFE_NO_PAD.decode(sig).map_err(|_| TicketError::Malformed)?;
        let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| TicketError::Malformed)?;
        self.key
            .verify(body.as_bytes(), &Signature::from_bytes(&sig_arr))
            .map_err(|_| TicketError::BadSignature)?;
        let payload = URL_SAFE_NO_PAD.decode(body).map_err(|_| TicketError::Malformed)?;
        let ticket: Ticket = serde_json::from_slice(&payload).map_err(|_| TicketError::Malformed)?;
        if ticket.exp <= now {
            return Err(TicketError::Expired);
        }
        if ticket.exp > now + MAX_TTL_SECS {
            return Err(TicketError::TooLong);
        }
        Ok(ticket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (TicketSigner, TicketVerifier) {
        let (signer, _seed, public) = TicketSigner::generate();
        (signer, TicketVerifier::from_public_b64(&public).unwrap())
    }

    #[test]
    fn round_trip() {
        let (s, v) = pair();
        let t = v.verify(&s.mint("promobar", "mid1", "r1", 30)).unwrap();
        assert_eq!((t.app.as_str(), t.mid.as_str()), ("promobar", "mid1"));
    }

    #[test]
    fn rejects_tampered_payload() {
        let (s, v) = pair();
        let token = s.mint("promobar", "mid1", "r1", 30);
        let (_, sig) = token.split_once('.').unwrap();
        let forged = Ticket { app: "promobar".into(), mid: "other".into(), rid: "r1".into(), exp: now_secs() + 30 };
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged).unwrap());
        assert_eq!(v.verify(&format!("{body}.{sig}")), Err(TicketError::BadSignature));
    }

    #[test]
    fn rejects_other_key() {
        let (s, _) = pair();
        let (_, v2) = pair();
        assert_eq!(v2.verify(&s.mint("a", "b", "c", 30)), Err(TicketError::BadSignature));
    }

    #[test]
    fn rejects_expired() {
        let (s, v) = pair();
        let token = s.mint("a", "b", "c", 30);
        assert_eq!(v.verify_at(&token, now_secs() + 31), Err(TicketError::Expired));
    }

    #[test]
    fn caps_lifetime() {
        let (s, v) = pair();
        let token = s.mint("a", "b", "c", 3600);
        assert!(v.verify_at(&token, now_secs() + MAX_TTL_SECS - 1).is_ok());
        assert_eq!(v.verify_at(&token, now_secs() + MAX_TTL_SECS + 1), Err(TicketError::Expired));
    }
}
