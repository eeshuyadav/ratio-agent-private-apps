use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rand::Rng;
use rand::distributions::Alphanumeric;
use ratio_common::secrets::{GatewayApp, GatewaySecrets, PlatformApp, PlatformSecrets};
use ratio_common::{Registry, TicketSigner};

fn word(n: usize) -> String {
    rand::thread_rng().sample_iter(&Alphanumeric).take(n).map(char::from).collect()
}

fn write_private(path: &Path, value: &impl serde::Serialize) -> anyhow::Result<()> {
    let mut f = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(path)?;
    f.write_all(&serde_json::to_vec_pretty(value)?)?;
    Ok(())
}

pub fn write(apps_dir: &Path, out: &Path) -> anyhow::Result<()> {
    let registry = Registry::load_dir(apps_dir)?;
    std::fs::create_dir_all(out)?;
    let (_, seed, public) = TicketSigner::generate();
    let internal_key = word(40);
    let mut g_apps = BTreeMap::new();
    let mut p_apps = BTreeMap::new();
    for m in registry.iter() {
        let client_secret = word(40);
        g_apps.insert(m.slug.clone(), GatewayApp { client_secret: client_secret.clone() });
        p_apps.insert(
            m.slug.clone(),
            PlatformApp { client_id: format!("dev-{}", m.slug), client_secret, db_password: word(24) },
        );
    }
    let db_host = std::env::var("DB_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let db_port = std::env::var("DB_PORT").unwrap_or_else(|_| "3306".into());
    write_private(
        &out.join("gateway-secrets.json"),
        &GatewaySecrets { ticket_signing_seed: seed, session_key: word(40), internal_key: internal_key.clone(), apps: g_apps },
    )?;
    write_private(
        &out.join("platform-secrets.json"),
        &PlatformSecrets {
            ticket_public_key: public,
            internal_key,
            token_key: STANDARD.encode(rand::thread_rng().r#gen::<[u8; 32]>()),
            platform_db_url: format!("mysql://ratio_platform:{}@{db_host}:{db_port}/ratio_platform", word(24)),
            apps: p_apps,
        },
    )?;
    println!("wrote {}/gateway-secrets.json and {}/platform-secrets.json", out.display(), out.display());
    Ok(())
}
