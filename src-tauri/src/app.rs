//! What the interface can do, independent of Tauri so other front ends (MCP) can reuse it.
use crate::{
    envfile, guard,
    history::{History, Run},
    job::{Event, Job, Mode, Outcome, Request},
    model::{Config, Env, Project, Store},
    pg::{self, Fail, Tools},
    secrets::{self, Keychain},
};
use serde::Serialize;
use std::{
    fs,
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

pub struct App {
    dir: PathBuf,
    home: PathBuf,
    cfg: Mutex<Config>,
    pub(crate) history: Mutex<History>,
    pub(crate) keys: Box<dyn Keychain>,
    running: Mutex<Option<Arc<AtomicBool>>>,
}

pub(crate) struct Busy<'a>(&'a App, pub Arc<AtomicBool>);
impl Drop for Busy<'_> { fn drop(&mut self) { *lock(&self.0.running) = None; } }

#[derive(Serialize)]
pub struct Dump { pub name: String, pub bytes: u64, pub at: String }

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|p| p.into_inner()) }
fn clean_name(s: &str) -> String { s.chars().map(|c| if c.is_alphanumeric() || " _-.".contains(c) { c } else { '_' }).collect::<String>().trim_matches(['.', ' ']).to_string() }

impl App {
    pub fn open(dir: PathBuf, home: PathBuf, keys: Box<dyn Keychain>) -> Result<Self, String> {
        let a = Self::attach(dir, home, keys)?;
        lock(&a.history).close_interrupted()?;
        Ok(a)
    }
    /// Opens the same configuration next to a window that may be in the middle of a job.
    pub fn attach(dir: PathBuf, home: PathBuf, keys: Box<dyn Keychain>) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear {}: {e}", dir.display()))?;
        let file = dir.join("config.json");
        let cfg = match fs::read_to_string(&file) {
            // A damaged file is reported, never replaced by an empty one.
            Ok(t) => serde_json::from_str(&t).map_err(|e| format!("La configuración está dañada ({}): {e}", file.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Config::default(),
            Err(e) => return Err(format!("No se pudo leer {}: {e}", file.display())),
        };
        let history = History::open(&dir.join("history.db"))?;
        Ok(App { dir, home, cfg: Mutex::new(cfg), history: Mutex::new(history), keys, running: Mutex::new(None) })
    }
    /// What is saved now. The window may have changed it since this process started.
    pub fn saved_config(&self) -> Result<Config, String> {
        match fs::read_to_string(self.dir.join("config.json")) {
            Ok(t) => serde_json::from_str(&t).map_err(|e| format!("La configuración está dañada: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
            Err(e) => Err(format!("No se pudo leer la configuración: {e}")),
        }
    }
    pub fn config(&self) -> Config { lock(&self.cfg).clone() }
    pub fn busy(&self) -> bool { lock(&self.running).is_some() }
    pub(crate) fn idle(&self) -> Result<(), String> { if self.busy() { Err("Espera a que termine el traspaso en curso".into()) } else { Ok(()) } }
    pub(crate) fn change<T>(&self, f: impl FnOnce(&mut Config) -> Result<T, String>) -> Result<T, String> {
        let mut g = lock(&self.cfg);
        let mut next = g.clone();
        let out = f(&mut next)?;
        let json = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        envfile::write_private(&self.dir.join("config.json"), json.as_bytes()).map_err(|e| format!("No se pudo guardar la configuración: {e}"))?;
        *g = next;
        Ok(out)
    }
    pub fn folder(&self, p: &Project) -> PathBuf {
        if p.folder.trim().is_empty() { self.home.join("Compuerta").join(clean_name(&p.name)) } else { PathBuf::from(p.folder.trim()) }
    }
    pub fn tools(&self) -> Result<Tools, String> { pg::find_tools(&lock(&self.cfg).tools_dir.clone()) }
    pub fn set_tools_dir(&self, dir: String) -> Result<Tools, String> {
        let t = pg::find_tools(&dir)?;
        self.change(|c| { c.tools_dir = dir; Ok(()) })?;
        Ok(t)
    }

    /// Creates or edits a project. Its environments are edited one by one, never from here.
    pub fn save_project(&self, mut p: Project) -> Result<String, String> {
        self.idle()?;
        p.name = p.name.trim().to_string();
        if clean_name(&p.name).is_empty() { return Err("Falta el nombre del proyecto".into()); }
        if !p.folder.trim().is_empty() && !Path::new(p.folder.trim()).is_absolute() { return Err("La carpeta tiene que ser una ruta completa".into()); }
        p.log_tables = p.log_tables.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
        if let Some(t) = p.log_tables.iter().find(|t| !t.split_once('.').is_some_and(|(a, b)| !a.is_empty() && !b.is_empty()) || t.contains(['"', ' '])) {
            return Err(format!("\"{t}\" tiene que escribirse como esquema.tabla"));
        }
        self.change(|c| {
            if c.projects.iter().any(|x| x.id != p.id && x.name.eq_ignore_ascii_case(&p.name)) { return Err("Ya hay un proyecto con ese nombre".into()); }
            if p.id.is_empty() {
                p.id = uuid::Uuid::new_v4().to_string();
                (p.envs, p.agents) = (vec![], Default::default());
                let id = p.id.clone();
                c.projects.push(p);
                return Ok(id);
            }
            let old = c.project_mut(&p.id)?;
            (old.name, old.folder, old.log_tables) = (p.name, p.folder, p.log_tables);
            Ok(p.id)
        })
    }
    /// Forgets the project. Databases, dumps and `.env` files stay.
    pub fn delete_project(&self, id: &str) -> Result<(), String> {
        self.idle()?;
        for e in self.config().project(id)?.envs.iter().filter(|e| e.store == Store::Keychain) { self.keys.delete(&secrets::account(id, &e.id))?; }
        self.change(|c| { c.projects.retain(|p| p.id != id); Ok(()) })
    }
    pub fn save_env(&self, project: &str, mut e: Env, password: Option<String>, unlock: Option<String>) -> Result<String, String> {
        self.idle()?;
        for s in [&mut e.name, &mut e.host, &mut e.db, &mut e.user, &mut e.env_file, &mut e.env_var] { *s = s.trim().to_string(); }
        let cfg = self.config();
        let p = cfg.project(project)?;
        let old = p.envs.iter().find(|o| o.id == e.id).cloned();
        if old.is_none() { e.id = uuid::Uuid::new_v4().to_string(); }
        guard::check_save(old.as_ref(), &e, unlock.as_deref())?;
        if p.envs.iter().any(|o| o.id != e.id && o.name.eq_ignore_ascii_case(&e.name)) { return Err("Ya hay un entorno con ese nombre".into()); }
        secrets::save(self.keys.as_ref(), &self.folder(p), project, old.as_ref(), &mut e, password)?;
        self.change(|c| {
            let p = c.project_mut(project)?;
            let id = e.id.clone();
            if p.envs.iter().any(|o| o.id == e.id && (!o.same_server(&e) || o.kind != e.kind)) { p.agents.revoke(&id); }
            match p.envs.iter_mut().find(|o| o.id == e.id) { Some(o) => *o = e, None => p.envs.push(e) }
            Ok(id)
        })
    }
    pub fn delete_env(&self, project: &str, id: &str, unlock: Option<String>) -> Result<(), String> {
        self.idle()?;
        guard::check_unprotect(self.config().project(project)?.env(id)?, unlock.as_deref())?;
        self.keys.delete(&secrets::account(project, id))?;
        self.change(|c| { let p = c.project_mut(project)?; p.envs.retain(|e| e.id != id); p.agents.revoke(id); Ok(()) })
    }

    /// Connects with the values on screen, saved or not.
    pub fn test_env(&self, project: &str, e: Env, password: Option<String>) -> Result<String, String> {
        e.validate()?;
        let cfg = self.config();
        let p = cfg.project(project)?;
        let pw = match password.filter(|x| !x.is_empty()) {
            Some(x) => x,
            None => {
                // The saved password belongs to the saved server: do not send it to another one typed on screen.
                let saved = p.env(&e.id).map_err(|_| "Escribe la clave para probar la conexión".to_string())?;
                if !saved.same_server(&e) || saved.user != e.user { return Err("Cambiaste el servidor o el usuario: escribe la clave para probar".into()); }
                secrets::require(self.keys.as_ref(), &self.folder(p), p, saved)?
            }
        };
        let v = self.tools()?.sql(&e, &pw, &e.db, "SHOW server_version", &AtomicBool::new(false)).map_err(Fail::message)?;
        Ok(v.first().and_then(|v| v.split(' ').next()).unwrap_or_default().to_string())
    }
    /// Whether something listens there. Does not log in.
    pub fn reach(&self, project: &str, id: &str) -> Result<(), String> {
        let cfg = self.config();
        let e = cfg.project(project)?.env(id)?;
        let no = || format!("No responde.{}", if e.vpn { " Conecta la VPN" } else { " Revisa que esté encendido" });
        let mut addrs: Vec<_> = (e.host.trim_matches(['[', ']']), e.port).to_socket_addrs().map_err(|_| no())?.collect();
        addrs.sort_by_key(|a| a.is_ipv6()); // the refusal of ::1 is slow on Windows
        addrs.iter().any(|a| TcpStream::connect_timeout(a, Duration::from_secs(3)).is_ok()).then_some(()).ok_or_else(no)
    }

    pub fn dumps(&self, project: &str) -> Result<Vec<Dump>, String> {
        let cfg = self.config();
        let dir = self.folder(cfg.project(project)?);
        let mut v: Vec<Dump> = fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|f| {
            let name = f.file_name().into_string().ok()?;
            let m = f.metadata().ok()?;
            if !name.ends_with(".dump") || !m.is_file() || m.len() == 0 { return None; }
            let at: chrono::DateTime<chrono::Utc> = m.modified().ok()?.into();
            Some(Dump { name, bytes: m.len(), at: at.to_rfc3339() })
        }).collect();
        v.sort_by(|a, b| b.at.cmp(&a.at));
        Ok(v)
    }
    pub fn history(&self, project: &str) -> Result<Vec<Run>, String> { lock(&self.history).list(project) }
    pub fn run_log(&self, id: &str) -> Result<String, String> { lock(&self.history).log(id) }
    pub fn cancel(&self) { if let Some(c) = lock(&self.running).as_ref() { c.store(true, Ordering::SeqCst); } }

    /// Takes the only place for a job, until the value is dropped.
    pub(crate) fn begin(&self) -> Result<Busy<'_>, String> {
        let mut g = lock(&self.running);
        if g.is_some() { return Err("Ya hay un traspaso en curso".into()); }
        let cancel = Arc::new(AtomicBool::new(false));
        *g = Some(cancel.clone());
        Ok(Busy(self, cancel))
    }

    /// Runs one job to the end and records it. Only one runs at a time.
    pub fn run(&self, r: Request, emit: &dyn Fn(Event)) -> Result<Run, String> {
        let busy = self.begin()?;
        let cancel = &busy.1;

        let cfg = self.config();
        let p = cfg.project(&r.project)?;
        let name = |id: &str| p.env(id).map(|e| e.name.clone()).unwrap_or_default();
        let tools = self.tools()?;
        let (src_on, dst_on) = (r.mode != Mode::Restore, r.mode != Mode::Backup);
        let mut rec = Run {
            id: uuid::Uuid::new_v4().to_string(), at: chrono::Utc::now().to_rfc3339(),
            src: if src_on { name(&r.src) } else { String::new() }, dst: if dst_on { name(&r.dst) } else { String::new() },
            src_id: if src_on { r.src.clone() } else { String::new() }, dst_id: if dst_on { r.dst.clone() } else { String::new() },
            file: if src_on { String::new() } else { r.dump.clone() }, bytes: 0, secs: 0.0, status: "run".into(), ..Run::default()
        };
        lock(&self.history).save(&p.id, &rec, "")?;
        let (t0, log, mut out) = (Instant::now(), Mutex::new(String::new()), Outcome::default());
        let record = |e: Event| {
            if let Event::Log { line } = &e { let mut g = lock(&log); g.push_str(line); g.push('\n'); }
            emit(e);
        };
        let password = |p: &Project, e: &Env| secrets::require(self.keys.as_ref(), &self.folder(p), p, e);
        let res = Job { tools: &tools, cfg: &cfg, folder: self.folder(p), password: &password, cancel, emit: &record }.run(&r, &mut out);
        rec.secs = t0.elapsed().as_secs_f64();
        rec.bytes = out.bytes;
        if let Some(f) = out.file.as_ref().and_then(|f| f.file_name()) { rec.file = f.to_string_lossy().into_owned(); }
        let after = if out.touched { format!(" {} puede haber quedado incompleta: vuelve a restaurar antes de usarla.", rec.dst) } else if dst_on { format!(" {} no se tocó.", rec.dst) } else { " No quedó ningún archivo a medias.".into() };
        match res {
            Ok(()) => rec.status = "ok".into(),
            Err(Fail::Cancelled) => (rec.status, rec.message) = ("cancel".into(), format!("Cancelado.{after}")),
            Err(Fail::Error(m)) => (rec.status, rec.message) = ("fail".into(), format!("{}.{after}", m.trim_end_matches('.'))),
        }
        if !rec.message.is_empty() { record(Event::Log { line: rec.message.clone() }); }
        lock(&self.history).save(&p.id, &rec, &lock(&log))?;
        Ok(rec)
    }
}
