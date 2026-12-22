mod crypto;
mod db;
mod devsecrets;
mod error;
mod fetch;
mod policy;
mod provision;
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
    let secrets_path = PathBuf::from(env("PLATFORM_SECRETS", ".local/secrets/platform-secrets.json"));

    if args.get(1).map(String::as_str) == Some("dev-secrets") {
        let out = PathBuf::from(args.get(2).map(String::as_str).unwrap_or(".local/secrets"));
        return devsecrets::write(&apps_dir, &out);
    }
    if args.get(1).map(String::as_str) == Some("provision") {
        let admin_url = std::env::var("ADMIN_DB_URL").map_err(|_| anyhow::anyhow!("ADMIN_DB_URL is not set"))?;
        return provision::run(&apps_dir, &secrets_path, &admin_url).await;
    }

    let state = <state::AppState as state::Load>::load(&apps_dir, &secrets_path).await?;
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
