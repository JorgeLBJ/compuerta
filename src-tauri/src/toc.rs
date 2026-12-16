//! Reads the table of contents printed by `pg_restore --list`.
use std::collections::BTreeSet;

#[derive(Debug, Default, PartialEq)]
pub struct Toc {
    pub source_major: u32,
    pub extensions: Vec<String>,
    /// (schema, table). Names with spaces are left out: the listing does not delimit them.
    pub tables: BTreeSet<(String, String)>,
    pub entries: Vec<String>,
}

fn body(line: &str) -> Option<&str> {
    // "215; 1259 16386 TABLE public users postgres"
    let (id, rest) = line.split_once("; ")?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) { return None; }
    rest.splitn(3, ' ').nth(2)
}

pub fn parse(text: &str) -> Toc {
    let mut t = Toc::default();
    for line in text.lines().map(str::trim_end) {
        if let Some((_, v)) = line.split_once("Dumped from database version: ") {
            t.source_major = v.split(|c: char| !c.is_ascii_digit()).next().and_then(|n| n.parse().ok()).unwrap_or(0);
        }
        let Some(b) = body(line) else { continue };
        t.entries.push(line.into());
        if let Some(r) = b.strip_prefix("EXTENSION - ") {
            let n = r.split(' ').next().unwrap_or_default().to_string();
            if !n.is_empty() && !t.extensions.contains(&n) { t.extensions.push(n); }
        } else if let Some(r) = b.strip_prefix("TABLE ").filter(|r| !r.starts_with("DATA ") && !r.starts_with("ATTACH ")) {
            let w: Vec<&str> = r.split(' ').collect();
            if let [schema, name, _owner] = w[..] { t.tables.insert((schema.into(), name.into())); }
        }
    }
    t
}

impl Toc {
    /// Entries to restore. Extensions are created beforehand, because commenting on one needs to own it.
    pub fn selection(&self, skip_data: &[String]) -> Vec<&str> {
        let skip: Vec<String> = skip_data.iter().filter_map(|t| t.split_once('.')).map(|(s, n)| format!("TABLE DATA {s} {n} ")).collect();
        self.entries.iter().map(String::as_str).filter(|l| {
            let b = body(l).unwrap_or_default();
            !b.starts_with("EXTENSION - ") && !b.starts_with("COMMENT - EXTENSION ") && !skip.iter().any(|s| b.starts_with(s.as_str()))
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const LIST: &str = ";\n; Archive created at 2026-12-15\n;     Dumped from database version: 16.4 (Debian)\n;     Dumped by pg_dump version: 18.3\n;\n2; 3079 16385 EXTENSION - uuid-ossp \n3500; 0 0 COMMENT - EXTENSION \"uuid-ossp\" \n215; 1259 16386 TABLE public users postgres\n216; 1259 16390 TABLE app audit postgres\n217; 1259 16391 TABLE app my table postgres\n3501; 0 16386 TABLE DATA public users postgres\n3502; 0 16390 TABLE DATA app audit postgres\n3503; 0 16390 TABLE DATA app audit_old postgres\n3504; 0 0 TABLE ATTACH app part postgres\n";
    #[test]
    fn reads_version_extensions_and_tables() {
        let t = parse(LIST);
        assert_eq!((t.source_major, t.extensions.clone()), (16, vec!["uuid-ossp".to_string()]));
        assert_eq!(t.tables.into_iter().collect::<Vec<_>>(), [("app".into(), "audit".into()), ("public".into(), "users".into())]);
    }
    #[test]
    fn selection_skips_extensions_and_only_the_named_log_data() {
        let t = parse(LIST);
        let s = t.selection(&["app.audit".into()]).join("\n");
        assert!(!s.contains("EXTENSION") && !s.contains("TABLE DATA app audit postgres"));
        assert!(s.contains("TABLE app audit postgres") && s.contains("TABLE DATA app audit_old") && s.contains("TABLE DATA public users"));
    }
}
