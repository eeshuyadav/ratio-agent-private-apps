use std::path::Path;
use std::time::Duration;

use ratio_common::Registry;
use ratio_common::manifest::PLATFORM_TABLE;

use crate::dynamo;

pub async fn run(apps_dir: &Path) -> anyhow::Result<()> {
    let registry = Registry::load_dir(apps_dir)?;
    let client = dynamo::client().await;
    let mut ready = false;
    for _ in 0..60 {
        if client.list_tables().limit(1).send().await.is_ok() {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    anyhow::ensure!(ready, "DynamoDB is not reachable");
    dynamo::ensure_table(&client, PLATFORM_TABLE, false).await?;
    for m in registry.iter() {
        dynamo::ensure_table(&client, &m.table_name(), true).await?;
        println!("{}: table {}, entities {:?}", m.slug, m.table_name(), m.data.entities.keys().collect::<Vec<_>>());
    }
    Ok(())
}
