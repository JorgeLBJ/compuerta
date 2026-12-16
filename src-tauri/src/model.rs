//! Configuration types and their validation.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind { Prod, Dev, Local }

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Ssl { Require, Disable }

/// Where the password of an environment lives.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Store { Keychain, Env, Ask }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Env {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub host: String,
    pub port: u16,
    pub db: String,
    pub user: String,
    pub ssl: Ssl,
    pub store: Store,
    /// Relative to the project folder, or absolute.
    #[serde(default)]
    pub env_file: String,
    #[serde(default)]
    pub env_var: String,
    /// Also write host, port, database and user to the `.env`.
    #[serde(default)]
    pub env_full: bool,
    /// Only changes the hint shown when the server does not answer.
    #[serde(default)]
    pub vpn: bool,
    /// May receive data. Production needs an explicit unlock.
    #[serde(default)]
    pub dest: bool,
    /// A password is saved. Kept here so listing never opens the keychain.
    #[serde(default)]
    pub has_pw: bool,
}

/// What agents may do in a project, as lists of environment ids. Everything is off until chosen.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Agents {
    pub on: bool,
    pub query: Vec<String>,
    pub test: Vec<String>,
    pub apply: Vec<String>,
    /// Environments where scripts are applied without asking.
    pub no_ask: Vec<String>,
}
impl Agents {
    /// The permissions were given to one server: another one starts without them.
    pub fn revoke(&mut self, id: &str) { for v in [&mut self.query, &mut self.test, &mut self.apply, &mut self.no_ask] { v.retain(|x| x != id); } }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub folder: String,
    /// `schema.table` whose data is left out unless asked for.
    #[serde(default)]
    pub log_tables: Vec<String>,
    #[serde(default)]
    pub envs: Vec<Env>,
    #[serde(default)]
    pub agents: Agents,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default)]
    pub projects: Vec<Project>,
    /// Folder with pg_dump, pg_restore and psql. Empty: find it.
    #[serde(default)]
    pub tools_dir: String,
    /// The engram program. Empty: find it.
    #[serde(default)]
    pub engram_path: String,
}

impl Project {
    pub fn env(&self, id: &str) -> Result<&Env, String> {
        self.envs.iter().find(|e| e.id == id).ok_or_else(|| "Ese entorno ya no existe".into())
    }
}
impl Config {
    pub fn project(&self, id: &str) -> Result<&Project, String> {
        self.projects.iter().find(|p| p.id == id).ok_or_else(|| "Ese proyecto ya no existe".into())
    }
    pub fn project_mut(&mut self, id: &str) -> Result<&mut Project, String> {
        self.projects.iter_mut().find(|p| p.id == id).ok_or_else(|| "Ese proyecto ya no existe".into())
    }
}

pub fn is_loopback(host: &str) -> bool {
    matches!(norm_host(host).as_str(), "loopback")
}
fn norm_host(host: &str) -> String {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let ip = h.trim_matches(['[', ']']).parse::<std::net::IpAddr>().map(|i| i.to_canonical());
    if h == "localhost" || h == "localhost.localdomain" || ip.is_ok_and(|i| i.is_loopback() || i.is_unspecified()) { "loopback".into() } else { h }
}

impl Env {
    pub fn same_server(&self, o: &Env) -> bool { norm_host(&self.host) == norm_host(&o.host) && self.port == o.port }
    pub fn same_database(&self, o: &Env) -> bool { self.same_server(o) && self.db == o.db }

    /// libpq reads `a,b` as several hosts and a database containing `=` or `://` as a whole
    /// connection string, so either could silently point somewhere else.
    pub fn validate(&self) -> Result<(), String> {
        let bad = |s: &str, extra: &[char]| s.chars().any(|c| c.is_control() || extra.contains(&c));
        if self.name.trim().is_empty() { return Err("Falta el nombre".into()); }
        if self.host.trim().is_empty() { return Err("Falta el host".into()); }
        if bad(&self.host, &[',', ' ', '/', '=', '@']) { return Err("El host no es válido".into()); }
        // "127.1" or "0x7f.1": some systems read these as an address, which would hide the real server.
        if self.host.trim().starts_with(|c: char| c.is_ascii_digit()) && self.host.chars().all(|c| c.is_ascii_hexdigit() || c == '.' || c == 'x' || c == 'X')
            && self.host.trim().parse::<std::net::Ipv4Addr>().is_err() { return Err("Escribe la dirección IP completa".into()); }
        if self.port == 0 { return Err("El puerto no es válido".into()); }
        if self.db.trim().is_empty() { return Err("Falta la base".into()); }
        if bad(&self.db, &['=', '/', ':']) { return Err("El nombre de la base no es válido".into()); }
        if matches!(self.db.as_str(), "template0" | "template1") { return Err("Esa base es interna de Postgres".into()); }
        if self.user.trim().is_empty() || bad(&self.user, &[]) { return Err("Falta el usuario".into()); }
        if self.store == Store::Env {
            let file = std::path::Path::new(self.env_file.trim()).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
            if !file.ends_with(".env") && !file.starts_with(".env") { return Err("El archivo tiene que ser un .env, por ejemplo dev.env".into()); }
            let mut c = self.env_var.chars();
            if !c.next().is_some_and(|f| f.is_ascii_alphabetic() || f == '_') || !c.all(|f| f.is_ascii_alphanumeric() || f == '_') {
                return Err("El nombre de la variable no es válido".into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub fn sample(id: &str, kind: Kind, host: &str, port: u16) -> Env {
    Env { id: id.into(), name: id.into(), kind, host: host.into(), port, db: "app".into(), user: "postgres".into(), ssl: Ssl::Disable,
        store: Store::Ask, env_file: String::new(), env_var: String::new(), env_full: false, vpn: false, dest: kind != Kind::Prod, has_pw: false }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_values_libpq_would_read_as_another_connection() {
        let ok = sample("a", Kind::Dev, "db.test", 5432);
        assert!(ok.validate().is_ok());
        for host in ["a,b", "a b", "user@h", "/tmp", ""] { assert!(Env { host: host.into(), ..ok.clone() }.validate().is_err(), "{host}"); }
        for db in ["host=prod", "postgres://x/y", "template1", ""] { assert!(Env { db: db.into(), ..ok.clone() }.validate().is_err(), "{db}"); }
    }
    #[test]
    fn every_spelling_of_this_machine_is_recognised_or_refused() {
        let a = sample("a", Kind::Prod, "127.0.0.1", 5432);
        for h in ["localhost", "LOCALHOST.", "::1", "[::1]", "127.0.0.2", "0.0.0.0", "::ffff:127.0.0.1", "localhost.localdomain"] { assert!(a.same_server(&sample("b", Kind::Dev, h, 5432)), "{h}"); }
        for h in ["127.1", "0x7f.0.0.1", "2130706433"] { assert!(sample("b", Kind::Dev, h, 5432).validate().is_err(), "{h}"); }
        for h in ["10.0.0.5", "db.test", "1password.test", "dead.beef"] { assert!(sample("b", Kind::Dev, h, 5432).validate().is_ok(), "{h}"); }
    }
    #[test]
    fn env_files_must_look_like_env_files() {
        let e = |f: &str| Env { store: Store::Env, env_file: f.into(), env_var: "X".into(), ..sample("a", Kind::Dev, "h", 1) }.validate().is_ok();
        assert!(e("dev.env") && e(".env.local") && e("C:/x/backup-prod.env"));
        assert!(!e("config.json") && !e("history.db") && !e(""));
    }
    #[test]
    fn loopback_names_are_the_same_server() {
        let a = sample("a", Kind::Local, "localhost", 5432);
        assert!(a.same_database(&sample("b", Kind::Dev, "127.0.0.1", 5432)));
        assert!(!a.same_server(&sample("b", Kind::Dev, "127.0.0.1", 5433)));
    }
}
