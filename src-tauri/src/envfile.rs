//! Reads and updates single keys of a `.env`, leaving every other line as it was.
use std::{fs, io::Write, path::Path};

fn key_of(line: &str) -> Option<&str> {
    let l = line.trim_start();
    if l.starts_with('#') { return None; }
    let l = l.strip_prefix("export ").unwrap_or(l);
    l.split_once('=').map(|(k, _)| k.trim())
}

pub fn get(text: &str, key: &str) -> Option<String> {
    let line = text.trim_start_matches('\u{feff}').lines().rev().find(|l| key_of(l) == Some(key))?;
    let v = line.split_once('=')?.1.trim();
    let inner = |q: char| v.len() >= 2 && v.starts_with(q) && v.ends_with(q);
    Some(if inner('\'') { v[1..v.len() - 1].into() }
        else if inner('"') { unescape(&v[1..v.len() - 1]) }
        else { v.into() })
}

/// Backslash only escapes what a shell would let it escape inside double quotes.
fn unescape(v: &str) -> String {
    let (mut out, mut it) = (String::new(), v.chars().peekable());
    while let Some(c) = it.next() {
        match it.peek() { Some(&n) if c == '\\' && "\\\"$`".contains(n) => { out.push(n); it.next(); } _ => out.push(c) }
    }
    out
}

fn quote(v: &str) -> String {
    if v.chars().all(|c| c.is_ascii_alphanumeric() || "_-.:/@+,%".contains(c)) { v.into() }
    else if !v.contains('\'') { format!("'{v}'") }
    else { format!("\"{}\"", v.chars().map(|c| if "\\\"$`".contains(c) { format!("\\{c}") } else { c.into() }).collect::<String>()) }
}

pub fn set(text: &str, pairs: &[(&str, &str)]) -> String {
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text.split_inclusive('\n').map(String::from).collect();
    for (k, v) in pairs {
        let new = format!("{k}={}", quote(v));
        match lines.iter().rposition(|l| key_of(l.trim_start_matches('\u{feff}')) == Some(k)) {
            // Each line keeps its own ending.
            Some(i) => lines[i] = new + if lines[i].ends_with("\r\n") { "\r\n" } else if lines[i].ends_with('\n') { "\n" } else { "" },
            None => {
                if let Some(l) = lines.last_mut().filter(|l| !l.ends_with('\n')) { l.push_str(nl); }
                lines.push(new + nl);
            }
        }
    }
    lines.concat()
}

pub fn update(path: &Path, pairs: &[(&str, &str)]) -> Result<(), String> {
    if pairs.iter().any(|(_, v)| v.contains(['\n', '\r'])) { return Err("La clave no puede tener saltos de línea".into()); }
    let fail = |e: std::io::Error| format!("No se pudo escribir {}: {e}", path.display());
    let old = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(fail(e)),
    };
    // Write through a symbolic link instead of replacing it.
    let path = &path.canonicalize().unwrap_or_else(|_| path.into());
    write_private(path, set(&old, pairs).as_bytes()).map_err(fail)
}

/// Replaces the file in one step, so a crash never leaves it half written.
pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(d) = path.parent() { fs::create_dir_all(d)?; }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut o = fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn updates_one_key_and_keeps_the_rest() {
        let t = "# notes\r\nAPI=1\r\nPROD_DB_PASSWORD=old\r\n\r\nZ=2\r\n";
        assert_eq!(set(t, &[("PROD_DB_PASSWORD", "new")]), "# notes\r\nAPI=1\r\nPROD_DB_PASSWORD=new\r\n\r\nZ=2\r\n");
        assert_eq!(set("A=1", &[("B", "2")]), "A=1\nB=2\n");
        assert_eq!(set("A=1\r\nB=1\nC=1", &[("B", "2")]), "A=1\r\nB=2\nC=1");
        assert_eq!(set("# B=1\n", &[("B", "2")]), "# B=1\nB=2\n");
    }
    #[test]
    fn any_password_survives_the_round_trip() {
        for p in ["simple", "a b#c", "it's", "q\"uo\\te'", "$HOME`x`", "it's $HOME `x` \\n \\\\", "ñandú=="] { assert_eq!(get(&set("", &[("K", p)]), "K").as_deref(), Some(p)); }
    }
    #[test]
    fn reads_the_files_the_scripts_already_use() {
        assert_eq!(get("\u{feff}PROD_DB_PASSWORD=\"abc\"\r\n", "PROD_DB_PASSWORD").as_deref(), Some("abc"));
        assert_eq!(get("export DEV = x \n", "DEV").as_deref(), Some("x"));
        assert_eq!(get("DEVX=1\n", "DEV"), None);
    }
}
