use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rand::Rng;
use rand::distributions::Alphanumeric;
use ratio_common::TicketSigner;
use ratio_common::secrets::{INTERNAL_KEY, SESSION_KEY, TICKET_PUBLIC_KEY, TICKET_SIGNING_SEED, TOKEN_KEY};

use crate::envfile;

fn word(n: usize) -> String {
    rand::thread_rng().sample_iter(&Alphanumeric).take(n).map(char::from).collect()
}

pub fn fresh(existing: &std::collections::BTreeMap<String, String>) -> anyhow::Result<Vec<(&'static str, String)>> {
    let have = |k: &str| existing.get(k).is_some_and(|v| !v.trim().is_empty());
    let (seed, public) = if have(TICKET_SIGNING_SEED) {
        let signer = TicketSigner::from_seed_b64(&existing[TICKET_SIGNING_SEED])
            .map_err(|_| anyhow::anyhow!("{TICKET_SIGNING_SEED} in the env file is not a base64 32 byte seed"))?;
        (existing[TICKET_SIGNING_SEED].clone(), signer.public_b64())
    } else {
        anyhow::ensure!(
            !have(TICKET_PUBLIC_KEY),
            "{TICKET_PUBLIC_KEY} is set but {TICKET_SIGNING_SEED} is not; add the matching seed or remove the public key"
        );
        let (_, seed, public) = TicketSigner::generate();
        (seed, public)
    };
    Ok(vec![
        (TICKET_SIGNING_SEED, seed),
        (TICKET_PUBLIC_KEY, public),
        (SESSION_KEY, word(40)),
        (INTERNAL_KEY, word(40)),
        (TOKEN_KEY, STANDARD.encode(rand::thread_rng().r#gen::<[u8; 32]>())),
    ])
}

pub fn write(env_file: &Path) -> anyhow::Result<()> {
    let existing = envfile::read(env_file)?;
    let added = envfile::append_missing(env_file, &fresh(&existing)?)?;
    if added.is_empty() {
        println!("{}: every RUNTIME_* variable is already set", env_file.display());
    } else {
        println!("{}: added {}", env_file.display(), added.join(", "));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_key_follows_an_existing_seed() {
        let (signer, seed, public) = TicketSigner::generate();
        let existing = std::collections::BTreeMap::from([(TICKET_SIGNING_SEED.to_owned(), seed)]);
        let out = fresh(&existing).unwrap();
        let got = out.iter().find(|(k, _)| *k == TICKET_PUBLIC_KEY).unwrap();
        assert_eq!(got.1, public);
        assert_eq!(signer.public_b64(), public);
        let lone = std::collections::BTreeMap::from([(TICKET_PUBLIC_KEY.to_owned(), public)]);
        assert!(fresh(&lone).unwrap_err().to_string().contains(TICKET_SIGNING_SEED));
    }

    #[test]
    fn writes_every_variable_once() {
        let dir = std::env::temp_dir().join(format!("devsecrets-{}", uuid::Uuid::new_v4()));
        let path = dir.join("nested/.env");
        write(&path).unwrap();
        let first = envfile::read(&path).unwrap();
        for k in ratio_common::secrets::ALL {
            assert!(first.get(k).is_some_and(|v| !v.is_empty()), "{k}");
        }
        crate::crypto::TokenCipher::from_b64(&first[TOKEN_KEY]).unwrap();
        let signer = TicketSigner::from_seed_b64(&first[TICKET_SIGNING_SEED]).unwrap();
        assert_eq!(signer.public_b64(), first[TICKET_PUBLIC_KEY]);
        write(&path).unwrap();
        assert_eq!(envfile::read(&path).unwrap(), first);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
