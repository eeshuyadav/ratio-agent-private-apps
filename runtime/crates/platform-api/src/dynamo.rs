use std::time::Duration;

use aws_config::BehaviorVersion;
use aws_config::meta::region::RegionProviderChain;
use aws_config::timeout::TimeoutConfig;
use aws_sdk_dynamodb::Client;
use aws_sdk_dynamodb::config::Credentials;
use aws_sdk_dynamodb::error::{ProvideErrorMetadata, SdkError};
use aws_sdk_dynamodb::types::{
    AttributeDefinition, BillingMode, GlobalSecondaryIndex, KeySchemaElement, KeyType, OnDemandThroughput,
    PointInTimeRecoverySpecification, Projection, ProjectionType, ScalarAttributeType, TableStatus, TimeToLiveSpecification,
};

use crate::env;
use crate::error::ApiError;

pub const MAX_READ_UNITS: i64 = 50;
pub const MAX_WRITE_UNITS: i64 = 25;

pub fn endpoint() -> Option<String> {
    std::env::var("DYNAMODB_ENDPOINT").ok().filter(|s| !s.is_empty())
}

pub async fn client() -> Client {
    let region = RegionProviderChain::default_provider().or_else("us-east-1");
    let mut loader = aws_config::defaults(BehaviorVersion::latest())
        .region(region)
        .timeout_config(TimeoutConfig::builder().operation_timeout(Duration::from_secs(5)).build());
    if let Some(ep) = endpoint() {
        loader = loader.endpoint_url(ep);
        if std::env::var("AWS_ACCESS_KEY_ID").is_err() {
            loader = loader.credentials_provider(Credentials::new("local", "local", None, None, "dynamodb-local"));
        }
    } else {
        tracing::warn!("DYNAMODB_ENDPOINT is not set: using the AWS endpoint for {}", env("AWS_REGION", "us-east-1"));
    }
    Client::new(&loader.load().await)
}

pub fn code<E: ProvideErrorMetadata, R>(e: &SdkError<E, R>) -> Option<String> {
    e.code().map(str::to_owned)
}

pub fn is_conditional<E: ProvideErrorMetadata, R>(e: &SdkError<E, R>) -> bool {
    code(e).as_deref() == Some("ConditionalCheckFailedException")
}

pub fn api_error<E: ProvideErrorMetadata + std::error::Error + Send + Sync + 'static, R: std::fmt::Debug + Send + Sync + 'static>(
    e: SdkError<E, R>,
) -> ApiError {
    match code(&e).as_deref() {
        Some("ProvisionedThroughputExceededException" | "ThrottlingException" | "RequestLimitExceeded") => {
            ApiError::RateLimited("database throughput cap reached".into())
        }
        Some("ValidationException") => ApiError::BadRequest(format!("rejected by the database: {}", e.message().unwrap_or("invalid request"))),
        Some("ResourceNotFoundException") => ApiError::Unavailable("table is not provisioned".into()),
        Some("ItemCollectionSizeLimitExceededException") => ApiError::QuotaExceeded("partition size limit reached".into()),
        _ => match e {
            SdkError::DispatchFailure(_) | SdkError::TimeoutError(_) => ApiError::Unavailable("database unreachable".into()),
            other => ApiError::Internal(anyhow::anyhow!("dynamodb: {}", aws_sdk_dynamodb::error::DisplayErrorContext(other))),
        },
    }
}

fn key(name: &str, kind: KeyType) -> anyhow::Result<KeySchemaElement> {
    Ok(KeySchemaElement::builder().attribute_name(name).key_type(kind).build()?)
}

fn attr(name: &str) -> anyhow::Result<AttributeDefinition> {
    Ok(AttributeDefinition::builder().attribute_name(name).attribute_type(ScalarAttributeType::S).build()?)
}

fn caps() -> OnDemandThroughput {
    OnDemandThroughput::builder().max_read_request_units(MAX_READ_UNITS).max_write_request_units(MAX_WRITE_UNITS).build()
}

pub async fn ensure_table(client: &Client, name: &str, with_gsi1: bool) -> anyhow::Result<()> {
    let mut req = client
        .create_table()
        .table_name(name)
        .billing_mode(BillingMode::PayPerRequest)
        .on_demand_throughput(caps())
        .deletion_protection_enabled(true)
        .attribute_definitions(attr("PK")?)
        .attribute_definitions(attr("SK")?)
        .key_schema(key("PK", KeyType::Hash)?)
        .key_schema(key("SK", KeyType::Range)?);
    if with_gsi1 {
        req = req.attribute_definitions(attr("GSI1PK")?).attribute_definitions(attr("GSI1SK")?).global_secondary_indexes(
            GlobalSecondaryIndex::builder()
                .index_name("GSI1")
                .key_schema(key("GSI1PK", KeyType::Hash)?)
                .key_schema(key("GSI1SK", KeyType::Range)?)
                .projection(Projection::builder().projection_type(ProjectionType::All).build())
                .on_demand_throughput(caps())
                .build()?,
        );
    }
    match req.send().await {
        Ok(_) => println!("{name}: created"),
        Err(e) if code(&e).as_deref() == Some("ResourceInUseException") => println!("{name}: exists"),
        Err(e) => anyhow::bail!("create {name}: {}", aws_sdk_dynamodb::error::DisplayErrorContext(e)),
    }
    for _ in 0..60 {
        let d = client.describe_table().table_name(name).send().await?;
        if d.table().and_then(|t| t.table_status()) == Some(&TableStatus::Active) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let ttl = client
        .update_time_to_live()
        .table_name(name)
        .time_to_live_specification(TimeToLiveSpecification::builder().enabled(true).attribute_name("ttl").build()?)
        .send()
        .await;
    if let Err(e) = ttl {
        let msg = e.message().unwrap_or_default().to_owned();
        if !msg.contains("already enabled") {
            anyhow::bail!("ttl on {name}: {}", aws_sdk_dynamodb::error::DisplayErrorContext(e));
        }
    }
    let pitr = client
        .update_continuous_backups()
        .table_name(name)
        .point_in_time_recovery_specification(PointInTimeRecoverySpecification::builder().point_in_time_recovery_enabled(true).build()?)
        .send()
        .await;
    if let Err(e) = pitr {
        if endpoint().is_some() {
            println!("{name}: point-in-time recovery not available locally ({})", code(&e).unwrap_or_default());
        } else {
            anyhow::bail!("pitr on {name}: {}", aws_sdk_dynamodb::error::DisplayErrorContext(e));
        }
    }
    Ok(())
}
