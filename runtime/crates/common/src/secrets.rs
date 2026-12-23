pub const TICKET_SIGNING_SEED: &str = "RUNTIME_TICKET_SIGNING_SEED";
pub const TICKET_PUBLIC_KEY: &str = "RUNTIME_TICKET_PUBLIC_KEY";
pub const SESSION_KEY: &str = "RUNTIME_SESSION_KEY";
pub const INTERNAL_KEY: &str = "RUNTIME_INTERNAL_KEY";
pub const TOKEN_KEY: &str = "RUNTIME_TOKEN_KEY";

pub const ALL: [&str; 5] = [TICKET_SIGNING_SEED, TICKET_PUBLIC_KEY, SESSION_KEY, INTERNAL_KEY, TOKEN_KEY];

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("missing required environment variable{}: {} (set it in the root .env or the service environment, see runtime/README.md)", if .0.len() == 1 { "" } else { "s" }, .0.join(", "))]
pub struct MissingEnv(pub Vec<String>);

pub fn require<F: Fn(&str) -> Option<String>>(names: &[&str], get: F) -> Result<Vec<String>, MissingEnv> {
    let mut found = Vec::with_capacity(names.len());
    let mut missing = Vec::new();
    for name in names {
        match get(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()) {
            Some(v) => found.push(v),
            None => missing.push((*name).to_owned()),
        }
    }
    if missing.is_empty() { Ok(found) } else { Err(MissingEnv(missing)) }
}

pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

#[derive(Clone)]
pub struct GatewaySecrets {
    pub ticket_signing_seed: String,
    pub internal_key: String,
    pub session_key: Option<String>,
}

impl GatewaySecrets {
    pub fn from_lookup<F: Fn(&str) -> Option<String>>(get: F, need_session_key: bool) -> Result<Self, MissingEnv> {
        let mut names = vec![TICKET_SIGNING_SEED, INTERNAL_KEY];
        if need_session_key {
            names.push(SESSION_KEY);
        }
        let mut v = require(&names, &get)?.into_iter();
        let (ticket_signing_seed, internal_key) = (v.next().unwrap_or_default(), v.next().unwrap_or_default());
        let session_key = v.next().or_else(|| get(SESSION_KEY).filter(|s| !s.trim().is_empty()));
        Ok(Self { ticket_signing_seed, internal_key, session_key })
    }

    pub fn from_env(need_session_key: bool) -> Result<Self, MissingEnv> {
        Self::from_lookup(process_env, need_session_key)
    }
}

impl std::fmt::Debug for GatewaySecrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GatewaySecrets { .. }")
    }
}

#[derive(Clone)]
pub struct PlatformSecrets {
    pub ticket_public_key: String,
    pub internal_key: String,
    pub token_key: String,
}

impl PlatformSecrets {
    pub fn from_lookup<F: Fn(&str) -> Option<String>>(get: F) -> Result<Self, MissingEnv> {
        let mut v = require(&[TICKET_PUBLIC_KEY, INTERNAL_KEY, TOKEN_KEY], get)?.into_iter();
        Ok(Self {
            ticket_public_key: v.next().unwrap_or_default(),
            internal_key: v.next().unwrap_or_default(),
            token_key: v.next().unwrap_or_default(),
        })
    }

    pub fn from_env() -> Result<Self, MissingEnv> {
        Self::from_lookup(process_env)
    }
}

impl std::fmt::Debug for PlatformSecrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PlatformSecrets { .. }")
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn missing_variable_is_named_and_value_never_printed() {
        let err = PlatformSecrets::from_lookup(lookup(&[(TICKET_PUBLIC_KEY, "pub-value-123"), (INTERNAL_KEY, "internal-value-456")])).unwrap_err();
        assert_eq!(err.0, vec![TOKEN_KEY.to_owned()]);
        let msg = err.to_string();
        assert!(msg.contains("RUNTIME_TOKEN_KEY"), "{msg}");
        assert!(!msg.contains("pub-value-123") && !msg.contains("internal-value-456"), "{msg}");
    }

    #[test]
    fn every_missing_variable_is_listed_and_blank_counts_as_missing() {
        let err = GatewaySecrets::from_lookup(lookup(&[(INTERNAL_KEY, "  ")]), true).unwrap_err();
        assert_eq!(err.0, vec![TICKET_SIGNING_SEED.to_owned(), INTERNAL_KEY.to_owned(), SESSION_KEY.to_owned()]);
        assert!(err.to_string().starts_with("missing required environment variables: RUNTIME_TICKET_SIGNING_SEED, RUNTIME_INTERNAL_KEY, RUNTIME_SESSION_KEY"));
    }

    #[test]
    fn each_service_reads_only_its_own_variables() {
        let all = lookup(&[(TICKET_SIGNING_SEED, "seed"), (INTERNAL_KEY, "ik"), (TICKET_PUBLIC_KEY, "pk"), (TOKEN_KEY, "tk")]);
        let g = GatewaySecrets::from_lookup(&all, false).unwrap();
        assert_eq!((g.ticket_signing_seed.as_str(), g.internal_key.as_str(), g.session_key.as_deref()), ("seed", "ik", None));
        let p = PlatformSecrets::from_lookup(&all).unwrap();
        assert_eq!((p.ticket_public_key.as_str(), p.internal_key.as_str(), p.token_key.as_str()), ("pk", "ik", "tk"));
        let only_gateway = lookup(&[(TICKET_SIGNING_SEED, "seed"), (INTERNAL_KEY, "ik")]);
        assert!(GatewaySecrets::from_lookup(&only_gateway, false).is_ok());
        assert!(GatewaySecrets::from_lookup(&only_gateway, true).is_err());
        assert_eq!(PlatformSecrets::from_lookup(&only_gateway).unwrap_err().0, vec![TICKET_PUBLIC_KEY.to_owned(), TOKEN_KEY.to_owned()]);
    }

    #[test]
    fn debug_hides_values() {
        let p = PlatformSecrets { ticket_public_key: "a".into(), internal_key: "secret-ik".into(), token_key: "secret-tk".into() };
        assert!(!format!("{p:?}").contains("secret"));
    }
}
