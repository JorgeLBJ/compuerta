//! A backup, a restore, or both.
use crate::{
    guard,
    model::{Config, Env, Kind, Project},
    pg::{ident, literal, run, Fail, Out, Tools},
    toc,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode { Backup, Restore, Both }

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub project: String,
    pub mode: Mode,
    #[serde(default)]
    pub src: String,
    #[serde(default)]
    pub dst: String,
    /// File name inside the project folder. Only for `Restore`.
    #[serde(default)]
    pub dump: String,
    /// Include the data of the log tables.
    #[serde(default)]
    pub logs: bool,
    /// Restore over the database instead of creating it again.
    #[serde(default)]
    pub keep: bool,
    #[serde(default)]
    pub jobs: u8,
    #[serde(default)]
    pub grant: String,
    #[serde(default)]
    pub confirm: String,
    /// Passwords typed now, by environment. Never saved or logged.
    #[serde(default)]
    pub passwords: HashMap<String, String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    Progress { phase: &'static str, detail: String, pct: f64, fill: [f64; 2] },
    Log { line: String },
}

/// What is known about the run so far; filled in even when it fails.
#[derive(Clone, Debug, Default)]
pub struct Outcome { pub file: Option<PathBuf>, pub bytes: u64, pub touched: bool }

pub struct Job<'a> {
    pub tools: &'a Tools,
    pub cfg: &'a Config,
    pub folder: PathBuf,
    pub password: &'a dyn Fn(&Project, &Env) -> Result<String, String>,
    pub cancel: &'a AtomicBool,
    pub emit: &'a dyn Fn(Event),
}

/// A dump chosen from the list: a plain file name, never a path out of the folder.
pub fn dump_path(folder: &Path, name: &str) -> Result<PathBuf, String> {
    let plain = Path::new(name).file_name().is_some_and(|n| n == name) && !name.contains(['/', '\\', ':']);
    let p = folder.join(name);
    if !plain || !name.ends_with(".dump") || !p.is_file() { return Err("No se encontró ese respaldo".into()); }
    if fs::metadata(&p).map(|m| m.len()).unwrap_or(0) == 0 { return Err("Ese respaldo está vacío (0 bytes)".into()); }
    Ok(p)
}

/// Removes its file when dropped, unless it was renamed first.
pub(crate) struct Temp(pub PathBuf);
impl Drop for Temp { fn drop(&mut self) { let _ = fs::remove_file(&self.0); } }

impl Job<'_> {
    fn log(&self, line: impl Into<String>) { (self.emit)(Event::Log { line: line.into() }) }
    fn step(&self, phase: &'static str, detail: impl Into<String>, pct: f64, fill: [f64; 2]) {
        (self.emit)(Event::Progress { phase, detail: detail.into(), pct, fill })
    }

    pub fn run(&self, r: &Request, out: &mut Outcome) -> Result<(), Fail> {
        let p = self.cfg.project(&r.project)?;
        let src = if r.mode == Mode::Restore { None } else { Some(p.env(&r.src)?) };
        let dst = if r.mode == Mode::Backup { None } else { Some(p.env(&r.dst)?) };
        if let Some(d) = dst {
            guard::check_destination(self.cfg, src, d, &r.confirm)?;
            guard::check_addresses(self.cfg, d)?;
            if src.is_some_and(|s| s.db == d.db && guard::same_address(s, d)) { return Err(Fail::Error("El origen y el destino son la misma base".into())); }
        }
        if !r.grant.is_empty() && !valid_role(&r.grant) { return Err(Fail::Error("El usuario para los permisos no es válido".into())); }
        let chosen = if r.mode == Mode::Restore { Some(dump_path(&self.folder, &r.dump)?) } else { None };
        let pw = |e: &Env| match r.passwords.get(&e.id) { Some(v) if !v.is_empty() => Ok(v.clone()), _ => (self.password)(p, e) };

        // Ask the destination first: there is no point in a long backup that cannot be restored.
        let mut dst_ready = None;
        if let Some(d) = dst {
            self.step("connect", &d.host, 0.0, [0.0, 0.0]);
            let w = pw(d)?;
            let major = self.tools.server_major(d, &w, "template1", self.cancel)?;
            dst_ready = Some((d, w, major));
        }
        let path = match (src, chosen) {
            (Some(s), _) => self.backup(p, s, &pw(s)?, r, if dst.is_some() { 50.0 } else { 100.0 }, dst_ready.as_ref().map(|d| d.2), out)?,
            (None, Some(f)) => {
                // Copied or synced files can be cut short, and the listing alone would not show it.
                self.step("verify", "", 0.0, [0.0, 0.0]);
                self.read_all(&f)?;
                f
            }
            (None, None) => return Err(Fail::Error("Falta el origen".into())),
        };
        out.bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        out.file = Some(path.clone());
        if let Some((d, w, major)) = dst_ready { self.restore(p, d, &w, major, &path, r, if src.is_some() { 50.0 } else { 0.0 }, out)?; }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn backup(&self, p: &Project, s: &Env, pw: &str, r: &Request, span: f64, dst_major: Option<u32>, _out: &mut Outcome) -> Result<PathBuf, Fail> {
        s.validate()?;
        self.step("connect", &s.host, 0.0, [0.0, 0.0]);
        let major = self.tools.server_major(s, pw, &s.db, self.cancel)?;
        if major > self.tools.major {
            return Err(Fail::Error(format!("{} usa Postgres {major} y tienes las herramientas {}. Instala la versión {major} o más nueva", s.name, self.tools.major)));
        }
        if let Some(d) = dst_major.filter(|d| *d < major) { return Err(old_target(d, major)); }

        let skip: HashSet<&str> = if r.logs { HashSet::new() } else { p.log_tables.iter().map(String::as_str).collect() };
        let mut sizes: HashMap<String, f64> = HashMap::new();
        for row in self.tools.sql(s, pw, &s.db, "SELECT pg_table_size(c.oid) || ' ' || n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'", self.cancel)? {
            if let Some((n, t)) = row.split_once(' ') { if !skip.contains(t) { sizes.insert(t.into(), n.parse().unwrap_or(0.0)); } }
        }
        let total = sizes.values().sum::<f64>().max(1.0);

        fs::create_dir_all(&self.folder).map_err(|e| Fail::Error(format!("No se pudo crear {}: {e}", self.folder.display())))?;
        let safe: String = s.db.chars().map(|c| if c.is_ascii_alphanumeric() || "_-.".contains(c) { c } else { '_' }).collect();
        let path = self.folder.join(format!("{safe}_{}.dump", chrono::Local::now().format("%Y%m%d_%H%M%S")));
        if path.exists() { return Err(Fail::Error("Ya existe un respaldo con ese nombre. Vuelve a intentar".into())); }
        // Written under another name, so a half-made file is never taken for a backup.
        let partial = Temp(path.with_extension("dump.partial"));

        let mut c = self.tools.connected("pg_dump", s, pw);
        c.args(["--format=custom", "--no-owner", "--no-privileges", "--verbose"]).arg(format!("--dbname={}", s.db)).arg("--file").arg(&partial.0);
        for t in &skip { if let Some((a, b)) = t.split_once('.') { c.arg(format!("--exclude-table-data={}.{}", ident(a), ident(b))); } }
        self.log(format!("pg_dump {}:{}/{}", s.host, s.port, s.db));
        let (mut done, mut errors) = (0.0, String::new());
        // The table being copied, its size, and the file size when it started.
        let mut current = (String::new(), 0.0, 0u64);
        let mut best = 0.0f64;
        let written = || fs::metadata(&partial.0).map(|m| m.len()).unwrap_or(0);
        let mut show = |current: &(String, f64, u64), done: f64| {
            let bytes = written();
            // pg_dump only says when a table starts. Inside one, estimate from how much the file grew,
            // assuming data compresses to about a quarter, and never count it as finished.
            let inside = (bytes.saturating_sub(current.2) as f64 * 4.0).min(current.1 * 0.9);
            best = best.max(((done + inside) / total).min(1.0));
            self.step("dump", format!("{}|{bytes}", current.0), span * 0.94 * best, [best * 100.0, 0.0]);
        };
        let (st, _) = run(c, None, self.cancel, &mut |o| match o {
            Out::Line(l) => {
                self.log(l);
                if l.contains("error:") || l.contains("detail:") { errors.push_str(l); errors.push('\n'); }
                if let Some(t) = l.split("dumping contents of table \"").nth(1) {
                    done += current.1;
                    let name = t.trim_end_matches('"').to_string();
                    let bytes = sizes.get(&name).copied().unwrap_or(0.0);
                    current = (name, bytes, written());
                    show(&current, done);
                }
            }
            Out::Tick => show(&current, done),
        })?;
        if !st.success() { return Err(Fail::Error(crate::pg::explain(&errors, s))); }

        self.step("verify", "", span * 0.97, [100.0, 0.0]);
        self.read_all(&partial.0)?;
        fs::rename(&partial.0, &path).map_err(|e| Fail::Error(format!("No se pudo guardar el respaldo: {e}")))?;
        self.log("respaldo leído completo: sirve para restaurar");
        Ok(path)
    }

    /// Reads every byte of the archive, as a restore would, and throws the result away.
    fn read_all(&self, path: &Path) -> Result<(), Fail> {
        let mut c = self.tools.command("pg_restore");
        c.arg("--file").arg(if cfg!(windows) { "NUL" } else { "/dev/null" }).arg(path);
        let mut err = String::new();
        let (st, _) = run(c, None, self.cancel, &mut |o| if let Out::Line(l) = o { err.push_str(l); err.push(' '); })?;
        if st.success() { Ok(()) } else { Err(Fail::Error(format!("El respaldo está dañado o incompleto: {}", err.trim()))) }
    }

    pub(crate) fn list(&self, path: &Path) -> Result<toc::Toc, Fail> {
        let mut c = self.tools.command("pg_restore");
        c.arg("--list").arg(path);
        let mut err = String::new();
        let (st, text) = run(c, None, self.cancel, &mut |o| if let Out::Line(l) = o { err.push_str(l); })?;
        let t = toc::parse(&text);
        if !st.success() || t.entries.is_empty() && !text.contains("Dumped from") { return Err(Fail::Error(format!("No se pudo leer el respaldo. {err}"))); }
        Ok(t)
    }

    #[allow(clippy::too_many_arguments)]
    fn restore(&self, p: &Project, d: &Env, pw: &str, major: u32, path: &Path, r: &Request, base: f64, out: &mut Outcome) -> Result<(), Fail> {
        let fill0 = if base > 0.0 { 100.0 } else { 0.0 };
        let at = |x: f64| base + (100.0 - base) * x;
        let sql = |db: &str, q: &str| self.tools.sql(d, pw, db, q, self.cancel);
        self.step("prepare", "", at(0.0), [fill0, 0.0]);

        // Everything that can be refused is refused before touching the database.
        let t = self.list(path)?;
        if t.source_major > major { return Err(old_target(major, t.source_major)); }
        let available: HashSet<String> = sql("template1", "SELECT name FROM pg_available_extensions")?.into_iter().collect();
        let missing: Vec<&str> = t.extensions.iter().filter(|e| !available.contains(*e)).map(String::as_str).collect();
        if !missing.is_empty() {
            let hint = if missing.contains(&"vector") { format!(" Para vector usa la imagen pgvector/pgvector:pg{}", t.source_major) } else { String::new() };
            return Err(Fail::Error(format!("A {} le faltan extensiones: {}.{hint}", d.name, missing.join(", "))));
        }
        if !r.grant.is_empty() && sql("template1", &format!("SELECT 1 FROM pg_roles WHERE rolname = {}", literal(&r.grant)))?.is_empty() {
            return Err(Fail::Error(format!("En {} no existe el usuario {}", d.name, r.grant)));
        }
        if r.keep && sql("template1", &format!("SELECT 1 FROM pg_database WHERE datname = {}", literal(&d.db)))?.is_empty() {
            return Err(Fail::Error(format!("La base {} no existe en {}. Desmarca la opción de conservar para crearla", d.db, d.name)));
        }

        let skip: &[String] = if r.logs { &[] } else { &p.log_tables };
        let list = Temp(std::env::temp_dir().join(format!("compuerta-{}.toc", uuid::Uuid::new_v4())));
        let selected = t.selection(skip);
        fs::write(&list.0, selected.join("\n") + "\n").map_err(|e| Fail::Error(e.to_string()))?;

        if self.cancel.load(std::sync::atomic::Ordering::SeqCst) { return Err(Fail::Cancelled); }
        out.touched = true;
        if !r.keep {
            self.log(format!("creando de nuevo la base {}", d.db));
            // A database cannot be dropped while connected to it, so this works from template1.
            sql("template1", &format!("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = {} AND pid <> pg_backend_pid()", literal(&d.db)))?;
            sql("template1", &format!("DROP DATABASE IF EXISTS {}", ident(&d.db)))?;
            if d.kind == Kind::Local {
                // An image on another glibc leaves an old collation version in template1. Harmless when refused.
                match sql("template1", "ALTER DATABASE template1 REFRESH COLLATION VERSION") { Err(Fail::Cancelled) => return Err(Fail::Cancelled), _ => {} }
            }
            sql("template1", &format!("CREATE DATABASE {}", ident(&d.db)))?;
        }
        for e in &t.extensions { sql(&d.db, &format!("CREATE EXTENSION IF NOT EXISTS {} WITH SCHEMA public CASCADE", ident(e)))?; }

        let mut c = self.tools.connected("pg_restore", d, pw);
        c.args(["--no-owner", "--no-privileges", "--verbose"]).arg(format!("--dbname={}", d.db)).arg(format!("--jobs={}", r.jobs.clamp(1, 16)));
        if r.keep { c.args(["--clean", "--if-exists"]); }
        c.arg("--use-list").arg(&list.0).arg(path);
        self.log(format!("pg_restore {}:{}/{}", d.host, d.port, d.db));
        let (total, mut seen, mut text) = (selected.len().max(1) as f64, HashSet::new(), String::new());
        let (st, _) = run(c, None, self.cancel, &mut |o| if let Out::Line(l) = o {
            self.log(l);
            text.push_str(l);
            text.push('\n');
            let item = ["finished item ", "processing item "].iter().find_map(|k| l.split(k).nth(1));
            if let Some((id, what)) = item.and_then(|i| i.split_once(' ')) {
                if seen.insert(id.to_string()) {
                    let x = (seen.len() as f64 / total).min(1.0);
                    self.step("restore", what, at(0.94 * x), [fill0, x * 100.0]);
                }
            }
        })?;
        let mut errors = restore_errors(&text, major, st.success());

        if !r.grant.is_empty() {
            self.log(format!("permisos para {}", r.grant));
            let g = ident(&r.grant);
            let schemas: HashSet<&str> = t.tables.iter().map(|(s, _)| s.as_str()).collect();
            let q: String = schemas.into_iter().map(ident).map(|s| format!("GRANT USAGE ON SCHEMA {s} TO {g};\nGRANT ALL ON ALL TABLES IN SCHEMA {s} TO {g};\nGRANT ALL ON ALL SEQUENCES IN SCHEMA {s} TO {g};\nGRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA {s} TO {g};\nALTER DEFAULT PRIVILEGES IN SCHEMA {s} GRANT ALL ON TABLES TO {g};\nALTER DEFAULT PRIVILEGES IN SCHEMA {s} GRANT ALL ON SEQUENCES TO {g};\n")).collect();
            if !q.is_empty() { sql(&d.db, &q)?; }
        }

        self.step("check", "", at(0.97), [fill0, 100.0]);
        if !t.tables.is_empty() {
            let v: Vec<String> = t.tables.iter().map(|(s, n)| format!("({},{})", literal(s), literal(n))).collect();
            let absent = sql(&d.db, &format!("SELECT s || '.' || n FROM (VALUES {}) v(s, n) WHERE to_regclass(quote_ident(s) || '.' || quote_ident(n)) IS NULL", v.join(",")))?;
            for a in &absent { errors.push(format!("falta la tabla {a}")); self.log(format!("error: falta la tabla {a}")); }
        }
        sql(&d.db, "ANALYZE")?;
        self.log("ANALYZE: terminado");
        if !errors.is_empty() { return Err(Fail::Error(format!("{} {} al restaurar. El primero: {}", errors.len(), if errors.len() == 1 { "error" } else { "errores" }, errors[0]))); }
        Ok(())
    }
}

/// The errors that matter in the output of `pg_restore`.
///
/// Version 17 and later sets `transaction_timeout` on every connection, which older servers reject without
/// consequences. Parallel workers write at the same time and their lines get mixed, so this counts
/// occurrences in the whole text instead of judging each line.
pub(crate) fn restore_errors(text: &str, major: u32, ok: bool) -> Vec<String> {
    const TIMEOUT: &str = "unrecognized configuration parameter \"transaction_timeout\"";
    let harmless = if major < 17 { text.matches(TIMEOUT).count() } else { 0 };
    let real = text.matches("error: ").count().saturating_sub(harmless);
    if real == 0 {
        // Exit code 1 after finishing means "errors ignored"; without that line it died halfway.
        return if ok || text.contains("errors ignored on restore") { vec![] } else { vec!["pg_restore se detuvo antes de terminar".into()] };
    }
    let mut v: Vec<String> = text.lines().filter(|l| l.contains("ERROR:") && !l.contains(TIMEOUT)).map(|l| l.trim().to_string()).collect();
    if v.is_empty() { v = text.lines().filter(|l| l.contains("error: ") && !l.contains(TIMEOUT)).map(|l| l.trim().to_string()).collect(); }
    v.resize(real, "ver el registro".into());
    v
}

fn old_target(dst: u32, src: u32) -> Fail { Fail::Error(format!("El destino usa Postgres {dst} y el respaldo viene de la versión {src}. Necesitas un destino {src} o más nuevo")) }
fn valid_role(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase() || c == '_') && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_dump_name_cannot_leave_the_folder() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("a.dump"), "x").unwrap();
        fs::write(d.path().join("empty.dump"), "").unwrap();
        fs::create_dir(d.path().join("sub")).unwrap();
        assert!(dump_path(&d.path().join("sub"), "a.dump").is_err());
        assert!(dump_path(d.path(), "a.dump").is_ok());
        for n in ["../a.dump", "sub/../a.dump", "", "..", "a.txt"] { assert!(dump_path(&d.path().join("sub"), n).is_err(), "{n}"); }
        assert!(dump_path(d.path(), "empty.dump").unwrap_err().contains("0 bytes"));
    }
    #[test]
    fn mixed_lines_from_parallel_workers_are_not_errors() {
        let t = "ERROR:  unrecognized configuration parameter \"transaction_timeout\"\nCommand was: SET transaction_timeout = 0;\n";
        let mixed = format!("pg_restore: error: could not execute query: {t} pg_restore:from TOC entry 3454; 2604 16445 DEFAULT t9 id postgres\n pg_restore: error: error: could not execute query: {t}could not execute query: {t}");
        let end = "pg_restore: warning: errors ignored on restore: 2\n";
        assert!(restore_errors(&format!("{mixed}{end}"), 16, false).is_empty());
        // The same text is a problem where the setting exists, and when the end never came.
        assert_eq!(restore_errors(&format!("{mixed}{end}"), 17, false).len(), 3);
        assert_eq!(restore_errors(&mixed, 16, false), ["pg_restore se detuvo antes de terminar"]);
        let real = "pg_restore: error: could not execute query: ERROR:  relation \"x\" already exists\n";
        let v = restore_errors(&format!("{mixed}{real}{end}"), 16, false);
        assert!(v.len() == 1 && v[0].contains("already exists"));
        assert_eq!(restore_errors("pg_restore: error: could not read from input file: end of file\n", 16, false).len(), 1);
        assert!(restore_errors("", 18, true).is_empty());
    }
    #[test]
    fn roles_are_plain_names() {
        assert!(valid_role("app_dev"));
        for r in ["", "a b", "x;drop", "1a", "\"a\""] { assert!(!valid_role(r), "{r}"); }
    }
}
