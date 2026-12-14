use std::path::Path;

use ratio_common::Registry;
use ratio_common::secrets::{self, PlatformSecrets};
use sqlx::Connection;
use sqlx::Executor;
use sqlx::mysql::MySqlConnection;

fn safe_secret(s: &str) -> anyhow::Result<&str> {
    anyhow::ensure!(s.len() >= 16 && s.bytes().all(|c| c.is_ascii_alphanumeric()), "database passwords must be 16+ letters or digits");
    Ok(s)
}

pub async fn run(apps_dir: &Path, secrets_path: &Path, admin_url: &str) -> anyhow::Result<()> {
    let registry = Registry::load_dir(apps_dir)?;
    let secrets: PlatformSecrets = secrets::load(secrets_path)?;
    let mut conn = MySqlConnection::connect(admin_url).await?;

    let platform = url::Url::parse(&secrets.platform_db_url)?;
    let p_user = platform.username();
    let p_pass = safe_secret(platform.password().unwrap_or(""))?;
    let p_db = platform.path().trim_start_matches('/');
    anyhow::ensure!(ratio_common::manifest::valid_ident(p_user) && ratio_common::manifest::valid_ident(p_db), "bad platform db url");
    conn.execute(format!("CREATE DATABASE IF NOT EXISTS `{p_db}`").as_str()).await?;
    conn.execute(format!("CREATE USER IF NOT EXISTS '{p_user}'@'%' IDENTIFIED BY '{p_pass}'").as_str()).await?;
    conn.execute(format!("ALTER USER '{p_user}'@'%' IDENTIFIED BY '{p_pass}' WITH MAX_USER_CONNECTIONS 20").as_str()).await?;
    conn.execute(format!("GRANT SELECT, INSERT, UPDATE, DELETE ON `{p_db}`.* TO '{p_user}'@'%'").as_str()).await?;
    conn.execute(
        format!(
            "CREATE TABLE IF NOT EXISTS `{p_db}`.oauth_tokens (\
             app VARCHAR(40) NOT NULL, merchant_id VARCHAR(64) NOT NULL, access_token TEXT NOT NULL, \
             refresh_token TEXT NOT NULL, expires_at BIGINT NOT NULL, \
             updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, \
             PRIMARY KEY (app, merchant_id))"
        )
        .as_str(),
    )
    .await?;
    println!("platform schema {p_db} ready");

    for m in registry.iter() {
        let schema = m.schema();
        let creds = secrets.apps.get(&m.slug).ok_or_else(|| anyhow::anyhow!("no secrets for {}", m.slug))?;
        let pass = safe_secret(&creds.db_password)?;
        conn.execute(format!("CREATE DATABASE IF NOT EXISTS `{schema}`").as_str()).await?;
        conn.execute(format!("CREATE USER IF NOT EXISTS '{schema}'@'%' IDENTIFIED BY '{pass}'").as_str()).await?;
        conn.execute(
            format!("ALTER USER '{schema}'@'%' IDENTIFIED BY '{pass}' WITH MAX_USER_CONNECTIONS {}", m.limits.concurrency.max(5))
                .as_str(),
        )
        .await?;
        conn.execute(format!("GRANT SELECT, INSERT, UPDATE, DELETE ON `{schema}`.* TO '{schema}'@'%'").as_str()).await?;
        for t in &m.tables {
            conn.execute(
                format!(
                    "CREATE TABLE IF NOT EXISTS `{schema}`.`{t}` (\
                     merchant_id VARCHAR(64) NOT NULL, id VARCHAR(64) NOT NULL, data JSON NOT NULL, \
                     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, \
                     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, \
                     PRIMARY KEY (merchant_id, id))"
                )
                .as_str(),
            )
            .await?;
        }
        println!("{}: schema {schema}, user {schema}, tables {:?}", m.slug, m.tables);
    }
    Ok(())
}
