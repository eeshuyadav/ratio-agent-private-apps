use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub fn default_path() -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    for dir in cwd.ancestors() {
        if dir.join(".git").exists() {
            return dir.join(".env");
        }
    }
    cwd.join(".env")
}

pub fn parse(text: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((k, v)) = line.split_once('=') else { continue };
        let mut v = v.trim();
        if v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\''))) {
            v = &v[1..v.len() - 1];
        }
        out.insert(k.trim().to_owned(), v.to_owned());
    }
    out
}

pub fn read(path: &Path) -> anyhow::Result<BTreeMap<String, String>> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(parse(&t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(anyhow::anyhow!("{}: {e}", path.display())),
    }
}

pub fn append_missing(path: &Path, entries: &[(&str, String)]) -> anyhow::Result<Vec<String>> {
    let existing = read(path)?;
    let todo: Vec<&(&str, String)> = entries.iter().filter(|(k, _)| existing.get(*k).is_none_or(|v| v.trim().is_empty())).collect();
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    let needs_newline = std::fs::read(path).map(|b| !b.is_empty() && !b.ends_with(b"\n")).unwrap_or(false);
    let mut f = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(path).map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    let mut buf = String::new();
    if needs_newline && !todo.is_empty() {
        buf.push('\n');
    }
    for (k, v) in &todo {
        anyhow::ensure!(!v.contains('\n') && !v.is_empty(), "value for {k} is empty or spans lines");
        buf.push_str(&format!("{k}={v}\n"));
    }
    f.write_all(buf.as_bytes())?;
    Ok(todo.iter().map(|(k, _)| (*k).to_owned()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_only_missing_keys_and_keeps_mode_600() {
        let dir = std::env::temp_dir().join(format!("envfile-{}", uuid::Uuid::new_v4()));
        let path = dir.join(".env");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, "OTHER=1\nexport RUNTIME_A=\"keep\"\nRUNTIME_B=").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let added = append_missing(&path, &[("RUNTIME_A", "new".into()), ("RUNTIME_B", "b".into()), ("RUNTIME_C", "c".into())]).unwrap();
        assert_eq!(added, vec!["RUNTIME_B", "RUNTIME_C"]);
        let got = read(&path).unwrap();
        assert_eq!(got["RUNTIME_A"], "keep");
        assert_eq!(got["RUNTIME_C"], "c");
        assert_eq!(got["OTHER"], "1");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(append_missing(&path, &[("RUNTIME_A", "x".into()), ("RUNTIME_C", "y".into())]).unwrap().is_empty());
        assert_eq!(read(&path).unwrap()["RUNTIME_C"], "c");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
