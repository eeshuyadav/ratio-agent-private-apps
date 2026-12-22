use ratio_common::Ticket;
use ratio_common::ticket::Kind;

use crate::error::{ApiError, ApiResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Capability {
    DbRead,
    DbWrite,
    Storefront,
    Queue,
    Fetch,
    Ratio,
}

impl Capability {
    fn name(self) -> &'static str {
        match self {
            Capability::DbRead => "data reads",
            Capability::DbWrite => "data writes",
            Capability::Storefront => "storefront.publishConfig",
            Capability::Queue => "ctx.queue",
            Capability::Fetch => "ctx.fetch",
            Capability::Ratio => "ctx.ratio",
        }
    }
}

const READ_OPS: &[&str] = &["get", "list", "query"];

pub fn db_capability(op: &str) -> Capability {
    if READ_OPS.contains(&op) { Capability::DbRead } else { Capability::DbWrite }
}

pub fn allowed(kind: Kind, cap: Capability) -> bool {
    match kind {
        Kind::Public => cap == Capability::DbRead,
        Kind::Admin | Kind::Webhook | Kind::Job | Kind::Cron | Kind::Install => true,
    }
}

pub fn require(t: &Ticket, cap: Capability) -> ApiResult<()> {
    if allowed(t.kind, cap) {
        return Ok(());
    }
    tracing::warn!(app = %t.app, mid = %t.mid, rid = %t.rid, kind = %t.kind, capability = cap.name(), "capability denied for ticket kind");
    Err(ApiError::Forbidden(format!("{} is not allowed from a {} handler", cap.name(), t.kind)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_CAPS: [Capability; 6] =
        [Capability::DbRead, Capability::DbWrite, Capability::Storefront, Capability::Queue, Capability::Fetch, Capability::Ratio];

    fn ticket(kind: Kind) -> Ticket {
        Ticket { app: "a".into(), mid: "m".into(), rid: "r".into(), kind, exp: 0 }
    }

    #[test]
    fn public_reads_only() {
        assert!(require(&ticket(Kind::Public), Capability::DbRead).is_ok());
        for cap in [Capability::DbWrite, Capability::Storefront, Capability::Queue, Capability::Fetch, Capability::Ratio] {
            assert!(matches!(require(&ticket(Kind::Public), cap), Err(ApiError::Forbidden(_))), "{cap:?}");
        }
    }

    #[test]
    fn trusted_kinds_have_full_access() {
        for kind in [Kind::Admin, Kind::Webhook, Kind::Job, Kind::Cron, Kind::Install] {
            for cap in ALL_CAPS {
                assert!(allowed(kind, cap), "{kind} {cap:?}");
            }
        }
    }

    #[test]
    fn db_ops_map_to_read_or_write() {
        for op in ["get", "list", "query"] {
            assert_eq!(db_capability(op), Capability::DbRead, "{op}");
        }
        for op in ["put", "delete", "increment", "anything", "", "GET"] {
            assert_eq!(db_capability(op), Capability::DbWrite, "{op}");
        }
    }

    #[test]
    fn public_cannot_use_any_write_op() {
        for op in ["put", "delete", "increment"] {
            assert!(require(&ticket(Kind::Public), db_capability(op)).is_err(), "{op}");
        }
    }
}
