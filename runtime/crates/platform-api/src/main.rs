mod appcreds;
mod crypto;
mod db;
mod devsecrets;
mod dynamo;
mod envfile;
mod error;
mod fetch;
mod keys;
mod migrate;
mod policy;
mod provision;
mod ratelimit;
mod ratio;
mod routes;
mod state;

use std::net::SocketAddr;
use std::path::PathBuf;

use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();

    let args: Vec<String> = std::env::args().collect();
    let apps_dir = PathBuf::from(env("APPS_DIR", "apps"));
    if args.get(1).map(String::as_str) == Some("dev-secrets") {
        let out = args.get(2).map(PathBuf::from).unwrap_or_else(envfile::default_path);
        return devsecrets::write(&out);
    }
    if args.get(1).map(String::as_str) == Some("migrate-secrets") {
        let (Some(old), Some(out)) = (args.get(2), args.get(3)) else {
            anyhow::bail!("usage: platform-api migrate-secrets <old-secrets-dir> <env-file>");
        };
        return migrate::run(std::path::Path::new(old), std::path::Path::new(out)).await;
    }
    if args.get(1).map(String::as_str) == Some("provision") {
        return provision::run(&apps_dir).await;
    }

    let secrets = ratio_common::secrets::PlatformSecrets::from_env().map_err(|e| anyhow::anyhow!("platform api: {e}"))?;
    let state = <state::AppState as state::Load>::load(&apps_dir, secrets).await?;
    let addr: SocketAddr = env("PLATFORM_ADDR", "127.0.0.1:4100").parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "platform api listening");
    let app = routes::router(state.clone()).merge(ratio::internal_router(state, env("DEV_INSTALL_ROUTE", "") == "1"));
    axum::serve(listener, app).await?;
    Ok(())
}

pub fn env(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_owned())
}
