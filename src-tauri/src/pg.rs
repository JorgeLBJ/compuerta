//! Runs pg_dump, pg_restore and psql.
use crate::model::{Env, Ssl};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, mpsc},
    thread,
    time::Duration,
};

#[derive(Debug, PartialEq)]
pub enum Fail { Cancelled, Error(String) }
impl From<String> for Fail { fn from(s: String) -> Self { Fail::Error(s) } }
impl Fail {
    pub fn message(self) -> String { match self { Fail::Cancelled => "Cancelado".into(), Fail::Error(e) => e } }
}

#[derive(Clone, Debug)]
pub struct Tools { pub dir: PathBuf, pub major: u32, pub version: String }

pub(crate) const EXE: &str = if cfg!(windows) { ".exe" } else { "" };

pub(crate) fn quiet(mut c: Command) -> Command {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000); // no console window
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0); // so cancelling reaches pg_restore's workers
    c
}

fn inspect(dir: &Path) -> Option<Tools> {
    if !["pg_dump", "pg_restore", "psql"].iter().all(|t| dir.join(format!("{t}{EXE}")).is_file()) { return None; }
    let out = quiet(Command::new(dir.join(format!("pg_dump{EXE}")))).arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let version = text.split_whitespace().find(|w| w.starts_with(|c: char| c.is_ascii_digit()))?.to_string();
    let major = version.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()?;
    Some(Tools { dir: dir.into(), major, version })
}

/// The configured folder, or the newest installation found.
pub fn find_tools(custom: &str) -> Result<Tools, String> {
    if !custom.trim().is_empty() {
        return inspect(Path::new(custom.trim())).ok_or_else(|| format!("En {custom} no están pg_dump, pg_restore y psql"));
    }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    let mut children = |root: &str, prefix: &str, tail: &str| {
        for d in std::fs::read_dir(root).into_iter().flatten().flatten() {
            if d.file_name().to_string_lossy().starts_with(prefix) { dirs.push(d.path().join(tail)); }
        }
    };
    if cfg!(windows) {
        children(r"C:\Program Files\PostgreSQL", "", "bin");
    } else {
        // Apps opened from Finder do not inherit the terminal's PATH.
        for root in ["/opt/homebrew/opt", "/usr/local/opt"] { children(root, "libpq", "bin"); children(root, "postgresql", "bin"); }
        children("/Applications/Postgres.app/Contents/Versions", "", "bin");
        children("/usr/lib/postgresql", "", "bin");
    }
    dirs.iter().filter_map(|d| inspect(d)).max_by_key(|t| t.major)
        .ok_or_else(|| "No encontré pg_dump, pg_restore y psql. Instala las herramientas de Postgres o elige su carpeta".into())
}

impl Tools {
    pub fn command(&self, tool: &str) -> Command {
        let mut c = quiet(Command::new(self.dir.join(format!("{tool}{EXE}"))));
        // Inherited settings could redirect the connection or change the messages we read.
        for k in ["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS", "PGPASSFILE", "PGDATABASE", "PGTARGETSESSIONATTRS"] { c.env_remove(k); }
        c.envs([("LC_ALL", "C"), ("LC_MESSAGES", "C"), ("LANG", "C"), ("PGAPPNAME", "compuerta")]);
        c
    }
    pub fn connected(&self, tool: &str, e: &Env, pw: &str) -> Command {
        let mut c = self.command(tool);
        c.env("PGHOST", e.host.trim()).env("PGPORT", e.port.to_string()).env("PGUSER", &e.user).env("PGPASSWORD", pw)
            .env("PGSSLMODE", if e.ssl == Ssl::Require { "require" } else { "disable" })
            .env("PGCONNECT_TIMEOUT", "10").arg("--no-password");
        if let Some(ip) = local_shortcut(&e.host, e.port) { c.env("PGHOSTADDR", ip); }
        c
    }
    /// Runs SQL and returns its rows, without headers. The SQL goes through stdin.
    pub fn sql(&self, e: &Env, pw: &str, db: &str, sql: &str, cancel: &AtomicBool) -> Result<Vec<String>, Fail> {
        let mut c = self.connected("psql", e, pw);
        c.env("PGCLIENTENCODING", "UTF8").args(["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"]).arg(format!("--dbname={db}"));
        let mut err = String::new();
        let (st, out) = run(c, Some(sql), cancel, &mut |o| if let Out::Line(l) = o { err.push_str(l); err.push('\n'); })?;
        if !st.success() { return Err(Fail::Error(explain(&err, e))); }
        Ok(out.lines().map(|l| l.trim_end_matches('\r')).filter(|l| !l.is_empty()).map(String::from).collect())
    }
    pub fn server_major(&self, e: &Env, pw: &str, db: &str, cancel: &AtomicBool) -> Result<u32, Fail> {
        let v = self.sql(e, pw, db, "SHOW server_version_num", cancel)?;
        v.first().and_then(|v| v.trim().parse::<u32>().ok()).map(|v| v / 10000)
            .ok_or_else(|| Fail::Error(format!("{} no respondió con su versión", e.name)))
    }
}

/// Windows takes two seconds to give up on `::1` when only IPv4 listens, as Docker does, and every step
/// connects again. The order libpq would follow is kept: IPv6 still wins when something answers there.
fn local_shortcut(host: &str, port: u16) -> Option<&'static str> {
    let up = |ip: &str, ms| format!("{ip}:{port}").parse().is_ok_and(|a| TcpStream::connect_timeout(&a, Duration::from_millis(ms)).is_ok());
    (cfg!(windows) && host.trim().eq_ignore_ascii_case("localhost") && !up("[::1]", 150) && up("127.0.0.1", 1000)).then_some("127.0.0.1")
}

/// Turns the usual connection errors into something the user can act on.
pub fn explain(err: &str, e: &Env) -> String {
    let has = |xs: &[&str]| xs.iter().any(|x| err.contains(x));
    if has(&["password authentication failed", "no password supplied"]) { return format!("{}: el usuario o la clave no son correctos", e.name); }
    if has(&["no encryption"]) { return format!("{} exige SSL. Elige \"Obligatorio\" en SSL", e.name); }
    if err.contains("database \"") && err.contains("does not exist") { return format!("{}: la base {} no existe en ese servidor", e.name, e.db); }
    if has(&["server closed the connection", "PQgetCopyData() failed", "connection to server was lost", "could not receive data from server", "SSL SYSCALL error"]) {
        return format!("Se cortó la conexión con {}.{}", e.name, if e.vpn { " Revisa la VPN y vuelve a intentar." } else { " Vuelve a intentar." });
    }
    // "localhost" is tried on two addresses: a refusal on one means nothing when the other one answered.
    if !err.contains("FATAL:") && has(&["timeout expired", "could not translate host", "Connection refused", "could not connect", "timed out", "No route to host", "Network is unreachable"]) {
        return format!("{} no responde en {}:{}.{}", e.name, e.host, e.port, if e.vpn { " Conecta la VPN y vuelve a intentar." } else { "" });
    }
    if has(&["does not support SSL"]) { return format!("{} no acepta SSL. Elige \"Sin SSL\" en Entornos", e.name); }
    let first = ["FATAL:", "ERROR:", "error:"].iter().find_map(|k| err.lines().find(|l| l.contains(k))).or(err.lines().next()).unwrap_or("error desconocido");
    format!("{}: {}", e.name, first.trim())
}

pub enum Out<'a> { Line(&'a str), Tick }

fn kill(child: &mut Child) {
    #[cfg(unix)]
    unsafe { libc::kill(-(child.id() as i32), libc::SIGTERM); }
    #[cfg(not(unix))]
    let _ = child.kill();
}

/// Runs a process to the end, or until cancelled. stderr arrives line by line; stdout is returned.
pub fn run(mut c: Command, stdin: Option<&str>, cancel: &AtomicBool, on: &mut dyn FnMut(Out)) -> Result<(ExitStatus, String), Fail> {
    if cancel.load(Ordering::SeqCst) { return Err(Fail::Cancelled); }
    let name = Path::new(c.get_program()).file_stem().unwrap_or_default().to_string_lossy().into_owned();
    c.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| Fail::Error(format!("No se pudo ejecutar {name}: {e}")))?;
    if let (Some(text), Some(mut pipe)) = (stdin.map(String::from), child.stdin.take()) {
        thread::spawn(move || { let _ = pipe.write_all(text.as_bytes()); });
    }
    let mut so = child.stdout.take().expect("piped");
    let out = thread::spawn(move || { let mut b = Vec::new(); let _ = so.read_to_end(&mut b); String::from_utf8_lossy(&b).into_owned() });
    let (tx, rx) = mpsc::channel::<String>();
    let se = child.stderr.take().expect("piped");
    thread::spawn(move || {
        let mut r = BufReader::new(se);
        let mut b = Vec::new();
        while matches!(r.read_until(b'\n', &mut b), Ok(n) if n > 0) {
            if tx.send(String::from_utf8_lossy(&b).trim_end().to_string()).is_err() { break; }
            b.clear();
        }
    });
    let mut cancelled = false;
    loop {
        if !cancelled && cancel.load(Ordering::SeqCst) { cancelled = true; kill(&mut child); }
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(l) => if !cancelled && !l.is_empty() { on(Out::Line(&l)) },
            Err(mpsc::RecvTimeoutError::Timeout) => if !cancelled { on(Out::Tick) },
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // stderr can close before the process ends, so keep honouring a cancel here too.
    let st = loop {
        if !cancelled && cancel.load(Ordering::SeqCst) { cancelled = true; kill(&mut child); }
        if let Some(s) = child.try_wait().map_err(|e| Fail::Error(e.to_string()))? { break s; }
        thread::sleep(Duration::from_millis(50));
    };
    let text = out.join().unwrap_or_default();
    if cancelled { return Err(Fail::Cancelled); }
    Ok((st, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{sample, Kind};
    #[test]
    fn the_shortcut_only_applies_when_ipv6_does_not_answer() {
        let v4 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = v4.local_addr().unwrap().port();
        assert_eq!(local_shortcut("localhost", port), cfg!(windows).then_some("127.0.0.1"));
        assert_eq!(local_shortcut("db.test", port), None);
        if let Ok(_v6) = std::net::TcpListener::bind(format!("[::1]:{port}")) { assert_eq!(local_shortcut("localhost", port), None); }
        drop(v4);
        assert_eq!(local_shortcut("localhost", port), None);
    }
    #[test]
    fn explains_the_cause_and_not_the_first_address_tried() {
        let e = sample("Prod", Kind::Prod, "localhost", 5432);
        let refused = "psql: error: connection to server at \"localhost\" (::1), port 5432 failed: Connection refused\n";
        let with = |l: &str| explain(&format!("{refused}connection to server at \"localhost\" (127.0.0.1), port 5432 failed: FATAL:  {l}\n"), &e);
        assert!(explain(refused, &e).contains("no responde"));
        assert!(with("no pg_hba.conf entry for host \"1.2.3.4\", user \"postgres\", database \"x\", no encryption").contains("exige SSL"));
        assert!(with("password authentication failed for user \"postgres\"").contains("clave"));
        assert!(with("database \"x\" does not exist").contains("no existe"));
        assert!(explain("pg_dump: error: Dumping the contents of table \"users\" failed: PQgetCopyData() failed.", &e).contains("Se cortó la conexión con Prod"));
        assert!(with("sorry, too many clients already").contains("too many clients"));
    }
}

pub fn ident(s: &str) -> String { format!("\"{}\"", s.replace('"', "\"\"")) }
pub fn literal(s: &str) -> String { format!("'{}'", s.replace('\'', "''")) }
