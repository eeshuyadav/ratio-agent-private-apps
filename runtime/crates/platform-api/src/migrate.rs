use std::collections::BTreeMap;
use std::path::Path;

use ratio_common::secrets::{INTERNAL_KEY, SESSION_KEY, TICKET_PUBLIC_KEY, TICKET_SIGNING_SEED, TOKEN_KEY};
use ratio_common::{TicketSigner, TicketVerifier};
use serde::Deserialize;

use crate::appcreds::{self, AppCreds};
use crate::crypto::TokenCipher;
use crate::envfile;

#[derive(Deserialize)]
struct OldApp {
    #[serde(default)]
    client_id: String,
    client_secret: String,
}

#[derive(Deserialize)]
struct OldGateway {
    ticket_signing_seed: String,
    session_key: String,
    internal_key: String,
    #[serde(default)]
    apps: BTreeMap<String, OldApp>,
}

#[derive(Deserialize)]
struct OldPlatform {
    ticket_public_key: String,
    internal_key: String,
    token_key: String,
    #[serde(default)]
    apps: BTreeMap<String, OldApp>,
}

fn read<T: for<'de> Deserialize<'de>>(path: &Path) -> anyhow::Result<T> {
    let raw = std::fs::read(path).map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
    serde_json::from_slice(&raw).map_err(|e| anyhow::anyhow!("{}: not a valid secrets file (line {} column {})", path.display(), e.line(), e.column()))
}

pub struct Plan {
    pub env: Vec<(&'static str, String)>,
    pub apps: BTreeMap<String, AppCreds>,
}

pub fn plan(old_dir: &Path, existing_env: &BTreeMap<String, String>) -> anyhow::Result<Plan> {
    let g: OldGateway = read(&old_dir.join("gateway-secrets.json"))?;
    let p: OldPlatform = read(&old_dir.join("platform-secrets.json"))?;
    anyhow::ensure!(g.internal_key == p.internal_key, "internal_key differs between gateway-secrets.json and platform-secrets.json");
    let signer = TicketSigner::from_seed_b64(&g.ticket_signing_seed).map_err(|_| anyhow::anyhow!("ticket_signing_seed is not a base64 32 byte seed"))?;
    TicketVerifier::from_public_b64(&p.ticket_public_key).map_err(|_| anyhow::anyhow!("ticket_public_key is not a base64 32 byte key"))?;
    anyhow::ensure!(signer.public_b64() == p.ticket_public_key.trim(), "ticket_public_key does not match ticket_signing_seed");
    TokenCipher::from_b64(&p.token_key).map_err(|_| anyhow::anyhow!("token_key is not a base64 32 byte key"))?;
    let env = vec![
        (TICKET_SIGNING_SEED, g.ticket_signing_seed.trim().to_owned()),
        (TICKET_PUBLIC_KEY, p.ticket_public_key.trim().to_owned()),
        (SESSION_KEY, g.session_key.trim().to_owned()),
        (INTERNAL_KEY, g.internal_key.trim().to_owned()),
        (TOKEN_KEY, p.token_key.trim().to_owned()),
    ];
    let conflicts: Vec<&str> = env
        .iter()
        .filter(|(k, v)| existing_env.get(*k).is_some_and(|cur| !cur.trim().is_empty() && cur.trim() != v))
        .map(|(k, _)| *k)
        .collect();
    anyhow::ensure!(
        conflicts.is_empty(),
        "the env file already sets {} to a different value; remove those lines and rerun so the old values (and stored merchant tokens) stay valid",
        conflicts.join(", ")
    );
    let mut apps = BTreeMap::new();
    for (slug, a) in p.apps.iter().chain(g.apps.iter()) {
        anyhow::ensure!(ratio_common::manifest::valid_slug(slug), "app slug {slug} is not valid");
        if a.client_secret.is_empty() {
            continue;
        }
        let creds = AppCreds { client_id: if a.client_id.is_empty() { format!("dev-{slug}") } else { a.client_id.clone() }, client_secret: a.client_secret.clone() };
        if let Some(prev) = apps.get(slug) {
            anyhow::ensure!(prev == &creds, "app {slug} has different credentials in the two files");
            continue;
        }
        apps.insert(slug.clone(), creds);
    }
    Ok(Plan { env, apps })
}

pub async fn run(old_dir: &Path, env_file: &Path) -> anyhow::Result<()> {
    let existing = envfile::read(env_file)?;
    let plan = plan(old_dir, &existing)?;
    let token_key = plan.env.iter().find(|(k, _)| *k == TOKEN_KEY).map(|(_, v)| v.clone()).unwrap_or_default();
    let cipher = TokenCipher::from_b64(&token_key)?;
    let dynamo = crate::dynamo::client().await;
    for (slug, creds) in &plan.apps {
        appcreds::store(&dynamo, &cipher, slug, creds).await.map_err(|e| anyhow::anyhow!("store credentials for {slug}: {e}"))?;
        let back = appcreds::load(&dynamo, &cipher, slug).await.map_err(|e| anyhow::anyhow!("read back {slug}: {e}"))?;
        anyhow::ensure!(back.as_ref() == Some(creds), "credentials for {slug} did not read back");
    }
    let added = envfile::append_missing(env_file, &plan.env)?;
    let slugs: Vec<&str> = plan.apps.keys().map(String::as_str).collect();
    println!("{}: added {}", env_file.display(), if added.is_empty() { "nothing (already set)".to_owned() } else { added.join(", ") });
    println!("app credentials stored in DynamoDB for: {}", if slugs.is_empty() { "none".to_owned() } else { slugs.join(", ") });
    println!("check the services start with the env file, then delete {}", old_dir.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(dir: &Path, token_key: &str) -> (String, String) {
        let (_, seed, public) = TicketSigner::generate();
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join("gateway-secrets.json"),
            serde_json::json!({ "ticket_signing_seed": seed, "session_key": "sess", "internal_key": "ik", "apps": { "promobar": { "client_id": "cid", "client_secret": "csec" } } }).to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("platform-secrets.json"),
            serde_json::json!({ "ticket_public_key": public, "internal_key": "ik", "token_key": token_key, "apps": { "promobar": { "client_id": "cid", "client_secret": "csec" }, "other": { "client_id": "oid", "client_secret": "osec" } } }).to_string(),
        )
        .unwrap();
        (seed, public)
    }

    #[test]
    fn plan_keeps_every_value_and_refuses_conflicts() {
        use base64::Engine;
        let dir = std::env::temp_dir().join(format!("migrate-{}", uuid::Uuid::new_v4()));
        let tk = base64::engine::general_purpose::STANDARD.encode([3u8; 32]);
        let (seed, public) = fixture(&dir, &tk);
        let p = plan(&dir, &BTreeMap::new()).unwrap();
        let env: BTreeMap<&str, &str> = p.env.iter().map(|(k, v)| (*k, v.as_str())).collect();
        assert_eq!(env[TOKEN_KEY], tk);
        assert_eq!(env[TICKET_SIGNING_SEED], seed);
        assert_eq!(env[TICKET_PUBLIC_KEY], public);
        assert_eq!(env[INTERNAL_KEY], "ik");
        assert_eq!(env[SESSION_KEY], "sess");
        assert_eq!(p.apps.keys().collect::<Vec<_>>(), ["other", "promobar"]);
        assert_eq!(p.apps["promobar"].client_secret, "csec");
        let same = BTreeMap::from([(TOKEN_KEY.to_owned(), tk.clone())]);
        assert!(plan(&dir, &same).is_ok());
        let other = BTreeMap::from([(TOKEN_KEY.to_owned(), "zzz-other-value".to_owned())]);
        let err = plan(&dir, &other).err().unwrap().to_string();
        assert!(err.contains(TOKEN_KEY) && !err.contains("zzz-other-value") && !err.contains(&tk), "{err}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
