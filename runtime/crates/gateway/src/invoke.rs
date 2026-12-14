use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

#[derive(Debug, thiserror::Error)]
pub enum InvokeError {
    #[error("function timed out")]
    Timeout,
    #[error("function crashed: {0}")]
    Crashed(String),
    #[error("function unavailable: {0}")]
    Unavailable(String),
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

pub enum Backend {
    Local { url: String, http: reqwest::Client },
    #[cfg(feature = "lambda")]
    Lambda { client: aws_sdk_lambda::Client, prefix: String },
}

pub struct Invoker {
    backend: Backend,
    dlq: PathBuf,
}

fn parse_reply(v: Value) -> Reply {
    let status = v.get("status").and_then(Value::as_u64).filter(|s| (200..600).contains(s)).unwrap_or(200) as u16;
    Reply { status, body: v.get("body").cloned().unwrap_or(Value::Null) }
}

impl Invoker {
    pub async fn from_env() -> anyhow::Result<Self> {
        let dlq = PathBuf::from(crate::env("DLQ_FILE", ".local/dead-letters.jsonl"));
        let kind = crate::env("INVOKER", "local");
        let backend = match kind.as_str() {
            "local" => Backend::Local {
                url: crate::env("RUNNER_URL", "http://127.0.0.1:4200").trim_end_matches('/').to_owned(),
                http: reqwest::Client::new(),
            },
            #[cfg(feature = "lambda")]
            "lambda" => {
                let conf = aws_config::load_from_env().await;
                Backend::Lambda { client: aws_sdk_lambda::Client::new(&conf), prefix: crate::env("FUNCTION_PREFIX", "ratio-app-") }
            }
            other => anyhow::bail!("unknown INVOKER {other}"),
        };
        Ok(Self { backend, dlq })
    }

    pub async fn call(&self, app: &str, event: &Value, timeout: Duration) -> Result<Reply, InvokeError> {
        match &self.backend {
            Backend::Local { url, http } => {
                let res = http
                    .post(format!("{url}/invoke/{app}"))
                    .header("x-timeout-ms", timeout.as_millis().to_string())
                    .timeout(timeout + Duration::from_secs(2))
                    .json(event)
                    .send()
                    .await
                    .map_err(|e| if e.is_timeout() { InvokeError::Timeout } else { InvokeError::Unavailable(e.to_string()) })?;
                match res.status().as_u16() {
                    200 => Ok(parse_reply(res.json().await.map_err(|e| InvokeError::Crashed(e.to_string()))?)),
                    504 => Err(InvokeError::Timeout),
                    s => Err(InvokeError::Crashed(format!("runner returned {s}"))),
                }
            }
            #[cfg(feature = "lambda")]
            Backend::Lambda { client, prefix } => {
                let out = client
                    .invoke()
                    .function_name(format!("{prefix}{app}"))
                    .qualifier("live")
                    .payload(aws_sdk_lambda::primitives::Blob::new(serde_json::to_vec(event).expect("event serializes")))
                    .send()
                    .await
                    .map_err(|e| InvokeError::Unavailable(e.to_string()))?;
                if let Some(err) = out.function_error() {
                    let msg = out.payload().map(|p| String::from_utf8_lossy(p.as_ref()).into_owned()).unwrap_or_default();
                    return Err(if msg.contains("Task timed out") { InvokeError::Timeout } else { InvokeError::Crashed(format!("{err}: {msg}")) });
                }
                let v: Value = out
                    .payload()
                    .and_then(|p| serde_json::from_slice(p.as_ref()).ok())
                    .unwrap_or(Value::Null);
                Ok(parse_reply(v))
            }
        }
    }

    pub async fn call_async<F>(self: std::sync::Arc<Self>, app: String, mut event: Value, timeout: Duration, mint: F)
    where
        F: Fn() -> String + Send,
    {
        let mut last = String::new();
        for attempt in 0..3u32 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(500 * 2u64.pow(attempt))).await;
            }
            event["ticket"] = Value::String(mint());
            match self.call(&app, &event, timeout).await {
                Ok(r) if r.status < 500 => return,
                Ok(r) => last = format!("status {}", r.status),
                Err(e) => last = e.to_string(),
            }
            tracing::warn!(%app, attempt, error = %last, "async run failed");
        }
        self.dead_letter(&app, &event, &last).await;
    }

    async fn dead_letter(&self, app: &str, event: &Value, error: &str) {
        let mut safe = event.clone();
        if let Some(o) = safe.as_object_mut() {
            o.remove("ticket");
        }
        let line = json!({ "app": app, "error": error, "event": safe, "at": ratio_common::ticket::now_secs() });
        tracing::error!(%app, %error, "dead letter");
        if let Some(dir) = self.dlq.parent() {
            let _ = tokio::fs::create_dir_all(dir).await;
        }
        if let Ok(mut f) = tokio::fs::OpenOptions::new().create(true).append(true).open(&self.dlq).await {
            let _ = f.write_all(format!("{line}\n").as_bytes()).await;
        }
    }
}
