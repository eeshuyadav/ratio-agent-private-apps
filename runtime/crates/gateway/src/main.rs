mod appcreds;
mod installs;
mod invoke;
mod limits;
mod routes;
mod session;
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
    let apps_dir = PathBuf::from(env("APPS_DIR", "apps"));
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("dev-session") {
        let mid = args.get(2).ok_or_else(|| anyhow::anyhow!("usage: gateway dev-session <mid>"))?;
        let key = ratio_common::secrets::require(&[ratio_common::secrets::SESSION_KEY], ratio_common::secrets::process_env)
            .map_err(|e| anyhow::anyhow!("gateway: {e}"))?
            .remove(0);
        let claims = session::Claims { mid: mid.clone(), exp: ratio_common::ticket::now_secs() + 3600 };
        println!("{}", session::sign(&claims, &key));
        return Ok(());
    }
    let dev_sessions = env("DEV_SESSION_TOKENS", "false") == "true";
    let secrets = ratio_common::secrets::GatewaySecrets::from_env(dev_sessions).map_err(|e| anyhow::anyhow!("gateway: {e}"))?;
    let state = state::build(&apps_dir, secrets, dev_sessions).await?;
    let addr: SocketAddr = env("GATEWAY_ADDR", "127.0.0.1:4000").parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "gateway listening");
    axum::serve(listener, routes::router(state)).await?;
    Ok(())
}

pub fn env(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_owned())
}
