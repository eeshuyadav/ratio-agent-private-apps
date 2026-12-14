use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rand::RngCore;

pub struct TokenCipher {
    cipher: Aes256Gcm,
}

impl TokenCipher {
    pub fn from_b64(key: &str) -> anyhow::Result<Self> {
        let raw = STANDARD.decode(key.trim())?;
        anyhow::ensure!(raw.len() == 32, "token key must be 32 bytes");
        Ok(Self { cipher: Aes256Gcm::new_from_slice(&raw).map_err(|e| anyhow::anyhow!("{e}"))? })
    }

    pub fn seal(&self, plain: &str, aad: &str) -> anyhow::Result<String> {
        let mut nonce = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        let ct = self
            .cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: plain.as_bytes(), aad: aad.as_bytes() })
            .map_err(|_| anyhow::anyhow!("encrypt failed"))?;
        let mut out = nonce.to_vec();
        out.extend(ct);
        Ok(STANDARD.encode(out))
    }

    pub fn open(&self, sealed: &str, aad: &str) -> anyhow::Result<String> {
        let raw = STANDARD.decode(sealed)?;
        anyhow::ensure!(raw.len() > 12, "sealed value too short");
        let (nonce, ct) = raw.split_at(12);
        let plain = self
            .cipher
            .decrypt(Nonce::from_slice(nonce), Payload { msg: ct, aad: aad.as_bytes() })
            .map_err(|_| anyhow::anyhow!("decrypt failed"))?;
        Ok(String::from_utf8(plain)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_aad_binding() {
        let key = STANDARD.encode([7u8; 32]);
        let c = TokenCipher::from_b64(&key).unwrap();
        let s = c.seal("tok", "promobar|mid1").unwrap();
        assert_eq!(c.open(&s, "promobar|mid1").unwrap(), "tok");
        assert!(c.open(&s, "other|mid1").is_err());
    }
}
