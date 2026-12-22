use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Auth {
    Admin,
    Public,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Route {
    pub auth: Auth,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cron {
    pub schedule: String,
    pub handler: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Limits {
    pub concurrency: u32,
    pub rps: u32,
    pub timeout_ms: u64,
    pub memory_mb: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self { concurrency: 10, rps: 20, timeout_ms: 10_000, memory_mb: 256 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityDef {
    pub pk: String,
    pub sk: String,
    #[serde(default)]
    pub gsi1pk: Option<String>,
    #[serde(default)]
    pub gsi1sk: Option<String>,
    #[serde(default)]
    pub ttl_days: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataBlock {
    #[serde(default)]
    pub entities: BTreeMap<String, EntityDef>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Part {
    Lit(String),
    Field(String),
}

pub const MAX_ENTITIES: usize = 50;
pub const MAX_TTL_DAYS: u32 = 3650;

pub fn valid_entity(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=40).contains(&b.len()) && b[0].is_ascii_uppercase() && b.iter().all(|c| c.is_ascii_alphanumeric())
}

pub fn valid_field(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=40).contains(&b.len())
        && b[0].is_ascii_alphabetic()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
        && s != "v"
}

fn lit_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "#_-.:".contains(c)
}

pub fn parse_template(t: &str) -> anyhow::Result<Vec<Part>> {
    anyhow::ensure!((1..=200).contains(&t.len()), "template must be 1 to 200 characters");
    let mut parts = Vec::new();
    let mut rest = t;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix('{') {
            let end = after.find('}').ok_or_else(|| anyhow::anyhow!("unclosed placeholder in {t}"))?;
            let name = &after[..end];
            anyhow::ensure!(valid_field(name), "invalid placeholder {{{name}}} in {t}");
            anyhow::ensure!(!matches!(parts.last(), Some(Part::Field(_))), "two placeholders must be separated by a literal in {t}");
            parts.push(Part::Field(name.to_owned()));
            rest = &after[end + 1..];
        } else {
            let end = rest.find('{').unwrap_or(rest.len());
            let lit = &rest[..end];
            anyhow::ensure!(lit.chars().all(lit_char), "template {t} may only use letters, digits, #_-.: and {{field}}");
            parts.push(Part::Lit(lit.to_owned()));
            rest = &rest[end..];
        }
    }
    Ok(parts)
}

pub fn template_fields(parts: &[Part]) -> impl Iterator<Item = &str> {
    parts.iter().filter_map(|p| match p {
        Part::Field(f) => Some(f.as_str()),
        Part::Lit(_) => None,
    })
}

impl EntityDef {
    pub fn validate(&self, name: &str) -> anyhow::Result<()> {
        anyhow::ensure!(valid_entity(name), "invalid entity name {name}: PascalCase letters and digits, up to 40");
        parse_template(&self.pk).map_err(|e| anyhow::anyhow!("{name}.pk: {e}"))?;
        parse_template(&self.sk).map_err(|e| anyhow::anyhow!("{name}.sk: {e}"))?;
        match (&self.gsi1pk, &self.gsi1sk) {
            (Some(p), Some(s)) => {
                parse_template(p).map_err(|e| anyhow::anyhow!("{name}.gsi1pk: {e}"))?;
                parse_template(s).map_err(|e| anyhow::anyhow!("{name}.gsi1sk: {e}"))?;
            }
            (None, None) => {}
            _ => anyhow::bail!("{name}: gsi1pk and gsi1sk go together"),
        }
        if let Some(d) = self.ttl_days {
            anyhow::ensure!((1..=MAX_TTL_DAYS).contains(&d), "{name}.ttlDays must be 1 to {MAX_TTL_DAYS}");
        }
        Ok(())
    }

    pub fn key_fields(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for t in [Some(&self.pk), Some(&self.sk), self.gsi1pk.as_ref(), self.gsi1sk.as_ref()].into_iter().flatten() {
            if let Ok(parts) = parse_template(t) {
                for f in template_fields(&parts) {
                    if !out.iter().any(|x| x == f) {
                        out.push(f.to_owned());
                    }
                }
            }
        }
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub data: DataBlock,
    #[serde(default)]
    pub routes: BTreeMap<String, Route>,
    #[serde(default)]
    pub webhooks: BTreeMap<String, String>,
    #[serde(default)]
    pub jobs: BTreeMap<String, String>,
    #[serde(default)]
    pub cron: BTreeMap<String, Cron>,
    #[serde(default)]
    pub fetch: Vec<String>,
    #[serde(default)]
    pub on_install: Option<String>,
    #[serde(default)]
    pub limits: Limits,
}

pub const TABLE_PREFIX: &str = "pa-";
pub const PLATFORM_TABLE: &str = "pa-platform";

pub fn table_name(slug: &str) -> String {
    format!("{TABLE_PREFIX}{slug}")
}

pub fn valid_slug(s: &str) -> bool {
    let b = s.as_bytes();
    (2..=31).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && s != "platform"
}

pub fn valid_ident(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=40).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

pub fn valid_mid(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric())
}

pub fn valid_handler(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=64).contains(&b.len()) && b[0].is_ascii_alphabetic() && b.iter().all(|c| c.is_ascii_alphanumeric())
}

pub fn valid_topic(s: &str) -> bool {
    let Some((resource, action)) = s.split_once('/') else { return false };
    let part = |p: &str| (1..=40).contains(&p.len()) && p.bytes().all(|c| c.is_ascii_lowercase() || c == b'_');
    part(resource) && part(action)
}

impl Manifest {
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(valid_slug(&self.slug), "invalid slug {}", self.slug);
        anyhow::ensure!(self.data.entities.len() <= MAX_ENTITIES, "more than {MAX_ENTITIES} entities");
        for (name, e) in &self.data.entities {
            e.validate(name)?;
        }
        let handlers = self
            .routes
            .keys()
            .chain(self.webhooks.values())
            .chain(self.jobs.values())
            .chain(self.cron.values().map(|c| &c.handler))
            .chain(self.on_install.iter());
        for h in handlers {
            anyhow::ensure!(valid_handler(h), "invalid handler name {h}");
        }
        for topic in self.webhooks.keys() {
            anyhow::ensure!(valid_topic(topic), "invalid webhook topic {topic}, expected resource/action such as orders/create");
        }
        for host in &self.fetch {
            anyhow::ensure!(
                !host.is_empty() && host.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-'),
                "invalid fetch host {host}"
            );
        }
        anyhow::ensure!(self.limits.timeout_ms <= 60_000, "timeout above 60 s");
        anyhow::ensure!(self.limits.concurrency >= 1, "concurrency must be at least 1");
        Ok(())
    }

    pub fn table_name(&self) -> String {
        table_name(&self.slug)
    }

    pub fn entity(&self, name: &str) -> Option<&EntityDef> {
        self.data.entities.get(name)
    }
}

#[derive(Debug, Clone, Default)]
pub struct Registry {
    apps: BTreeMap<String, Manifest>,
}

impl Registry {
    pub fn load_dir(dir: &Path) -> anyhow::Result<Self> {
        let mut apps = BTreeMap::new();
        for entry in std::fs::read_dir(dir)? {
            let path = entry?.path().join("manifest.json");
            if !path.is_file() {
                continue;
            }
            let manifest: Manifest = serde_json::from_slice(&std::fs::read(&path)?)
                .map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
            manifest.validate().map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
            apps.insert(manifest.slug.clone(), manifest);
        }
        Ok(Self { apps })
    }

    pub fn from_manifests(list: Vec<Manifest>) -> Self {
        Self { apps: list.into_iter().map(|m| (m.slug.clone(), m)).collect() }
    }

    pub fn get(&self, slug: &str) -> Option<&Manifest> {
        self.apps.get(slug)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Manifest> {
        self.apps.values()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idents() {
        assert!(valid_ident("promo_settings"));
        assert!(!valid_ident("promo`; drop"));
        assert!(!valid_ident("Promo"));
        assert!(valid_slug("evil-loop"));
        assert!(!valid_slug("../x"));
        assert!(valid_handler("saveSettings"));
        assert!(!valid_handler("__proto__"));
    }

    #[test]
    fn limits_are_camel_case() {
        let m: Manifest = serde_json::from_str(r#"{"slug":"ab","name":"x","limits":{"timeoutMs":2000,"memoryMb":64}}"#).unwrap();
        assert_eq!((m.limits.timeout_ms, m.limits.memory_mb, m.limits.rps), (2000, 64, 20));
    }

    #[test]
    fn table_name_per_app() {
        let m: Manifest = serde_json::from_str(r#"{"slug":"evil-loop","name":"x"}"#).unwrap();
        assert_eq!(m.table_name(), "pa-evil-loop");
        assert!(!valid_slug("platform"), "pa-platform is reserved");
    }

    fn manifest(data: &str) -> anyhow::Result<Manifest> {
        let m: Manifest = serde_json::from_str(&format!(r#"{{"slug":"ab","name":"x","data":{data}}}"#))?;
        m.validate()?;
        Ok(m)
    }

    #[test]
    fn templates_parse() {
        assert_eq!(
            parse_template("RULE#{ruleId}#X").unwrap(),
            vec![Part::Lit("RULE#".into()), Part::Field("ruleId".into()), Part::Lit("#X".into())]
        );
        assert_eq!(parse_template("{name}").unwrap(), vec![Part::Field("name".into())]);
        assert!(parse_template("A{b").is_err());
        assert!(parse_template("A{}").is_err());
        assert!(parse_template("{a}{b}").is_err());
        assert!(parse_template("A B").is_err());
        assert!(parse_template("A/{x}").is_err());
        assert!(parse_template("{v}").is_err());
        assert!(parse_template("").is_err());
    }

    #[test]
    fn data_block_validates() {
        let m = manifest(r#"{"entities":{"Rule":{"pk":"RULE#{ruleId}","sk":"META","gsi1pk":"RULES","gsi1sk":"{createdAt}","ttlDays":30}}}"#).unwrap();
        let rule = m.entity("Rule").unwrap();
        assert_eq!(rule.ttl_days, Some(30));
        assert_eq!(rule.key_fields(), vec!["ruleId".to_string(), "createdAt".to_string()]);
        assert!(manifest(r#"{"entities":{"rule":{"pk":"A","sk":"B"}}}"#).is_err(), "lower case entity");
        assert!(manifest(r#"{"entities":{"Rule":{"pk":"A","sk":"B","gsi1pk":"X"}}}"#).is_err(), "gsi1 half");
        assert!(manifest(r#"{"entities":{"Rule":{"pk":"A","sk":"B","ttlDays":0}}}"#).is_err(), "ttl zero");
        assert!(manifest(r#"{"entities":{"Rule":{"pk":"A","sk":"B","table":"pa-other"}}}"#).is_err(), "unknown key");
        assert!(manifest(r#"{"entities":{"Rule":{"pk":"M#{mid}","sk":"B"}}}"#).is_ok());
        assert!(manifest(r#"{"tables":["x"]}"#).is_err(), "old tables block");
    }
}

#[cfg(test)]
mod topic_tests {
    use super::valid_topic;

    #[test]
    fn webhook_topics_are_resource_slash_action() {
        assert!(valid_topic("orders/create"));
        assert!(valid_topic("app/uninstalled"));
        assert!(!valid_topic("order.created"));
        assert!(!valid_topic("orders/"));
        assert!(!valid_topic("Orders/Create"));
        assert!(!valid_topic("orders/create/extra"));
    }
}
