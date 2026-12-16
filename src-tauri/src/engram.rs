//! Moves Engram memories between computers with Engram's own program.
use crate::{
    app::App,
    job::Event,
    pg::{quiet, run, Fail, Out, EXE},
};
use serde::Serialize;
use std::{collections::BTreeSet, fs, path::{Path, PathBuf}, process::Command, sync::atomic::{AtomicBool, Ordering}};

#[derive(Serialize)]
pub struct Memories { pub name: String, pub count: u64 }

/// A file chosen to import. `project` is empty when it is not an export.
#[derive(Serialize)]
pub struct Export { pub path: String, pub name: String, pub project: String, pub count: u64, pub ok: bool }

fn find(custom: &str) -> Option<PathBuf> {
    if !custom.trim().is_empty() { return Some(PathBuf::from(custom.trim())).filter(|p| p.is_file()); }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    // Apps opened from Finder or the Start menu may not have the terminal's PATH.
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    if let Some(h) = std::env::var_os("HOME").or(std::env::var_os("USERPROFILE")) { dirs.extend(["go/bin", ".local/bin"].map(|d| Path::new(&h).join(d))); }
    if let Some(l) = std::env::var_os("LOCALAPPDATA") { dirs.push(Path::new(&l).join("engram").join("bin")); }
    dirs.iter().map(|d| d.join(format!("engram{EXE}"))).find(|f| f.is_file())
}

/// "  tienda-perfecta                1074 obs   113 sessions    11 prompts"
fn parse(text: &str) -> Vec<Memories> {
    text.lines().filter(|l| l.starts_with("  ")).filter_map(|l| {
        let (name, count) = l.split_once(" obs ")?.0.trim().rsplit_once(char::is_whitespace)?;
        Some(Memories { name: name.trim().into(), count: count.parse().ok()? })
    }).collect()
}

fn inspect(path: &str) -> Export {
    let name = Path::new(path).file_name().unwrap_or_default().to_string_lossy().into_owned();
    let read = || -> Option<(String, u64)> {
        let v: serde_json::Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        let (o, _) = (v.get("observations")?.as_array()?, v.get("sessions")?);
        let names: BTreeSet<&str> = o.iter().filter_map(|x| x.get("project")?.as_str()).collect();
        let first = names.first().copied().unwrap_or("sin nombre");
        Some((if names.len() > 1 { format!("{first} y {} más", names.len() - 1) } else { first.into() }, o.len() as u64))
    };
    let r = read();
    let ok = r.is_some();
    let (project, count) = r.unwrap_or_default();
    Export { path: path.into(), name, project, count, ok }
}

/// A file name for the project that does not exist yet in the folder.
fn free_name(dir: &Path, project: &str) -> PathBuf {
    let safe: String = project.chars().map(|c| if c.is_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect();
    let safe = safe.trim_matches(['.', '_']);
    let safe = if safe.is_empty() { "proyecto" } else { safe };
    (1..).map(|i| dir.join(if i == 1 { format!("{safe}.json") } else { format!("{safe} ({i}).json") })).find(|p| !p.exists()).expect("endless")
}

impl App {
    fn engram(&self) -> Result<PathBuf, String> { find(&self.config().engram_path).ok_or_else(|| "No encontramos Engram".into()) }

    fn run_engram(&self, args: &[&str], cancel: &AtomicBool) -> Result<String, Fail> {
        let mut c = quiet(Command::new(self.engram()?));
        c.args(args);
        let mut err = String::new();
        let (st, out) = run(c, None, cancel, &mut |o| if let Out::Line(l) = o { err.push_str(l); err.push('\n'); })?;
        if st.success() { return Ok(out); }
        let why = err.lines().chain(out.lines()).map(str::trim).rfind(|l| !l.is_empty() && !l.starts_with("Could not check for updates")).unwrap_or("error desconocido").to_string();
        Err(Fail::Error(format!("Engram: {why}")))
    }

    /// The projects Engram has here, or `None` when it is not installed.
    pub fn engram_projects(&self) -> Result<Option<Vec<Memories>>, String> {
        if self.engram().is_err() { return Ok(None); }
        let text = self.run_engram(&["projects", "list"], &AtomicBool::new(false)).map_err(Fail::message)?;
        let v = parse(&text);
        // Saying "no memories" when the listing changed its format would hide them.
        if v.is_empty() && text.contains("obs") { return Err("No se pudo entender la lista de Engram. Puede ser una versión más nueva".into()); }
        Ok(Some(v))
    }
    pub fn set_engram(&self, path: String) -> Result<(), String> {
        let name = Path::new(&path).file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
        if find(&path).is_none() || name != "engram" { return Err("Ese archivo no es el programa engram".into()); }
        self.change(|c| { c.engram_path = path; Ok(()) })
    }
    pub fn engram_inspect(&self, paths: &[String]) -> Vec<Export> { paths.iter().map(|p| inspect(p)).collect() }

    /// One file per project. Returns the files created, also when it stops halfway.
    pub fn engram_export(&self, projects: &[String], dir: &str, emit: &dyn Fn(Event)) -> Result<Vec<String>, String> {
        let busy = self.begin()?;
        let dir = Path::new(dir);
        if !dir.is_dir() { return Err("Esa carpeta no existe".into()); }
        let mut done = vec![];
        for (i, p) in projects.iter().enumerate() {
            emit(Event::Progress { phase: "engram", detail: p.clone(), pct: i as f64 / projects.len() as f64 * 100.0, fill: [0.0, 0.0] });
            let file = free_name(dir, p);
            let path = file.display().to_string();
            emit(Event::Log { line: format!("engram export {path} --project {p}") });
            let r = self.run_engram(&["export", &path, "--project", p], &busy.1).map_err(Fail::message).and_then(|_| {
                let x = inspect(&path);
                if x.ok { Ok(x) } else { Err("el archivo quedó incompleto".into()) }
            });
            if let Err(e) = r { let _ = fs::remove_file(&file); return Err(format!("{p}: {e}. Archivos ya creados: {}", done.len())); }
            done.push(path);
        }
        Ok(done)
    }
    /// Adds the memories of each file. Returns how many files were imported.
    pub fn engram_import(&self, paths: &[String], emit: &dyn Fn(Event)) -> Result<usize, String> {
        let busy = self.begin()?;
        for (i, p) in paths.iter().enumerate() {
            // Never killed halfway: cancelling waits for the current file.
            if busy.1.load(Ordering::SeqCst) { return Err(format!("Cancelado. Archivos ya importados: {i}. Repetirlo no duplica memorias")); }
            let x = inspect(p);
            if !x.ok { return Err(format!("{} no es una exportación de Engram. Archivos ya importados: {i}", x.name)); }
            emit(Event::Progress { phase: "engram", detail: x.project, pct: i as f64 / paths.len() as f64 * 100.0, fill: [0.0, 0.0] });
            emit(Event::Log { line: format!("engram import {p}") });
            let text = self.run_engram(&["import", p], &AtomicBool::new(false)).map_err(|e| format!("{}: {}. Archivos ya importados: {i}", x.name, e.message()))?;
            for l in text.lines().filter(|l| !l.trim().is_empty()) { emit(Event::Log { line: l.into() }); }
        }
        Ok(paths.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_the_project_list_even_with_paths_as_names() {
        let v = parse("Projects (3):\n  tienda-perfecta                1074 obs   113 sessions    11 prompts\n  E:\\MY DIR\\live    0 obs     1 session     18 prompts\n  x   1 obs   1 session   0 prompts\n");
        assert_eq!(v.iter().map(|m| (m.name.as_str(), m.count)).collect::<Vec<_>>(), [("tienda-perfecta", 1074), ("E:\\MY DIR\\live", 0), ("x", 1)]);
    }
    #[test]
    fn tells_exports_from_other_files_and_never_reuses_a_name() {
        let d = tempfile::tempdir().unwrap();
        let w = |n: &str, t: &str| { let p = d.path().join(n); fs::write(&p, t).unwrap(); inspect(&p.display().to_string()) };
        let x = w("a.json", r#"{"sessions":[],"observations":[{"project":"b"},{"project":"a"},{"project":"a"}]}"#);
        assert_eq!((x.ok, x.count, x.project.as_str(), x.name.as_str()), (true, 3, "a y 1 más", "a.json"));
        for t in ["", "{}", "[1]", r#"{"observations":3}"#] { assert!(!w("b.json", t).ok, "{t}"); }
        assert!(free_name(d.path(), "a").ends_with("a (2).json") && free_name(d.path(), "E:\\x\\..\\y").ends_with("E__x_.._y.json") && free_name(d.path(), "..").ends_with("proyecto.json"));
    }
}
