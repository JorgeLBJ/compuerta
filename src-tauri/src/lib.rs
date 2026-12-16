pub mod agents;
pub mod app;
pub mod engram;
pub mod envfile;
pub mod guard;
pub mod history;
pub mod job;
pub mod mcp;
pub mod model;
pub mod pg;
pub mod secrets;
pub mod toc;

use app::{App, Dump};
use engram::{Export, Memories};
use history::{Ask, Run};
use job::{Event, Request};
use model::{Agents, Config, Env, Project};
use serde::Serialize;
use std::{collections::HashMap, sync::Arc};
use tauri::{ipc::Channel, menu::{MenuBuilder, MenuItemBuilder}, tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent}, AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_opener::OpenerExt;

/// Keeps the reason when the configuration cannot be opened, so the window can show it.
struct Opened(Result<Arc<App>, String>);
type Core<'a> = State<'a, Opened>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot { config: Config, folders: HashMap<String, String>, tools: Option<String>, tools_error: Option<String>, os: &'static str, program: String }

/// Commands that touch disk, network or the keychain run off the interface thread.
async fn off<T: Send + 'static>(c: &Core<'_>, f: impl FnOnce(&App) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let a = c.0.clone()?;
    tauri::async_runtime::spawn_blocking(move || f(&a)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn snapshot(core: Core<'_>) -> Result<Snapshot, String> {
    off(&core, |a| {
        let config = a.config();
        let folders = config.projects.iter().map(|p| (p.id.clone(), a.folder(p).display().to_string())).collect();
        let t = a.tools();
        Ok(Snapshot { config, folders, tools: t.as_ref().ok().map(|t| format!("Postgres {} en {}", t.version, t.dir.display())), tools_error: t.err(), os: std::env::consts::OS, program: std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default() })
    }).await
}
#[tauri::command]
async fn save_project(core: Core<'_>, project: Project) -> Result<String, String> { off(&core, move |a| a.save_project(project)).await }
#[tauri::command]
async fn delete_project(core: Core<'_>, id: String) -> Result<(), String> { off(&core, move |a| a.delete_project(&id)).await }
#[tauri::command]
async fn save_env(core: Core<'_>, project: String, env: Env, password: Option<String>, unlock: Option<String>) -> Result<String, String> { off(&core, move |a| a.save_env(&project, env, password, unlock)).await }
#[tauri::command]
async fn delete_env(core: Core<'_>, project: String, id: String, unlock: Option<String>) -> Result<(), String> { off(&core, move |a| a.delete_env(&project, &id, unlock)).await }
#[tauri::command]
async fn test_env(core: Core<'_>, project: String, env: Env, password: Option<String>) -> Result<String, String> { off(&core, move |a| a.test_env(&project, env, password)).await }
#[tauri::command]
async fn reach(core: Core<'_>, project: String, id: String) -> Result<(), String> { off(&core, move |a| a.reach(&project, &id)).await }
#[tauri::command]
async fn dumps(core: Core<'_>, project: String) -> Result<Vec<Dump>, String> { off(&core, move |a| a.dumps(&project)).await }
#[tauri::command]
async fn history(core: Core<'_>, project: String) -> Result<Vec<Run>, String> { off(&core, move |a| a.history(&project)).await }
#[tauri::command]
async fn run_log(core: Core<'_>, id: String) -> Result<String, String> { off(&core, move |a| a.run_log(&id)).await }
#[tauri::command]
async fn set_tools_dir(core: Core<'_>, dir: String) -> Result<String, String> { off(&core, move |a| a.set_tools_dir(dir).map(|t| t.version)).await }
#[tauri::command]
async fn start(core: Core<'_>, request: Request, events: Channel<Event>) -> Result<Run, String> { off(&core, move |a| a.run(request, &|e| { let _ = events.send(e); })).await }
#[tauri::command]
fn cancel(core: Core<'_>) { if let Ok(a) = &core.0 { a.cancel(); } }
#[tauri::command]
async fn engram_projects(core: Core<'_>) -> Result<Option<Vec<Memories>>, String> { off(&core, |a| a.engram_projects()).await }
#[tauri::command]
async fn set_engram(core: Core<'_>, path: String) -> Result<(), String> { off(&core, move |a| a.set_engram(path)).await }
#[tauri::command]
async fn engram_inspect(core: Core<'_>, paths: Vec<String>) -> Result<Vec<Export>, String> { off(&core, move |a| Ok(a.engram_inspect(&paths))).await }
#[tauri::command]
async fn engram_export(core: Core<'_>, projects: Vec<String>, dir: String, events: Channel<Event>) -> Result<Vec<String>, String> { off(&core, move |a| a.engram_export(&projects, &dir, &|e| { let _ = events.send(e); })).await }
#[tauri::command]
async fn engram_import(core: Core<'_>, paths: Vec<String>, events: Channel<Event>) -> Result<usize, String> { off(&core, move |a| a.engram_import(&paths, &|e| { let _ = events.send(e); })).await }
#[tauri::command]
fn engram_site(app: AppHandle) -> Result<(), String> { app.opener().open_url("https://github.com/Gentleman-Programming/engram/releases/latest", None::<&str>).map_err(|e| e.to_string()) }
#[tauri::command]
async fn set_agents(core: Core<'_>, project: String, agents: Agents) -> Result<(), String> { off(&core, move |a| a.set_agents(&project, agents)).await }
#[tauri::command]
async fn agent_state(core: Core<'_>) -> Result<(Vec<String>, Vec<Ask>), String> { off(&core, |a| a.agent_state()).await }
#[tauri::command]
async fn answer(core: Core<'_>, id: String, yes: bool) -> Result<(), String> { off(&core, move |a| a.answer(&id, yes)).await }
#[tauri::command]
async fn reveal(app: tauri::AppHandle, core: Core<'_>, project: String, file: String) -> Result<(), String> {
    let path = off(&core, move |a| { let c = a.config(); job::dump_path(&a.folder(c.project(&project)?), &file) }).await?;
    app.opener().reveal_item_in_dir(path).map_err(|e| e.to_string())
}

fn show(app: &AppHandle) { if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); } }
fn busy(app: &AppHandle) -> bool { app.try_state::<Opened>().is_some_and(|o| o.0.as_ref().is_ok_and(|a| a.busy())) }

/// The icon next to the clock, or in the menu bar on macOS.
fn tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = MenuBuilder::new(app).item(&MenuItemBuilder::with_id("show", "Abrir Compuerta").build(app)?).separator().item(&MenuItemBuilder::with_id("quit", "Salir").build(app)?).build()?;
    let mut t = TrayIconBuilder::with_id("main").tooltip("Compuerta").menu(&menu).show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, e| match e.id().as_ref() { "show" => show(app), "quit" => app.exit(0), _ => {} })
        .on_tray_icon_event(|t, e| if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e { if !cfg!(target_os = "macos") { show(t.app_handle()); } });
    if let Some(i) = app.default_window_icon() { t = t.icon(i.clone()); }
    t.build(app).map(|_| ())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    // A trial is another application for the system, so it can run next to the installed one.
    if std::env::var_os("COMPUERTA_DATA").is_some() { context.config_mut().identifier.push_str(".trial"); }
    let r = tauri::Builder::default()
        // Two copies could restore into the same database at once. This plugin has to be the first one.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|t| {
            let p = t.path();
            // COMPUERTA_DATA keeps trial runs away from the real configuration.
            let (dir, home) = match std::env::var_os("COMPUERTA_DATA") {
                Some(d) => (d.clone().into(), d.into()),
                None => (p.app_data_dir()?, p.home_dir()?),
            };
            t.manage(Opened(App::open(dir, home, Box::new(secrets::System)).map(Arc::new)));
            if let Err(e) = tray(t.handle()) { eprintln!("Compuerta: {e}"); }
            Ok(())
        })
        .on_window_event(|w, e| if let WindowEvent::CloseRequested { api, .. } = e {
            // Without the icon there would be no way back, so then it really closes.
            if w.app_handle().tray_by_id("main").is_some() { api.prevent_close(); let _ = w.hide(); }
            else if busy(w.app_handle()) { api.prevent_close(); let _ = w.emit("close-blocked", ()); }
        })
        .invoke_handler(tauri::generate_handler![snapshot, save_project, delete_project, save_env, delete_env, test_env, reach, dumps, history, run_log, set_tools_dir, start, cancel, reveal,
            engram_projects, set_engram, engram_inspect, engram_export, engram_import, engram_site, set_agents, agent_state, answer])
        .build(context)
        .map(|a| a.run(|app, e| match e {
            RunEvent::ExitRequested { api, .. } if busy(app) => { api.prevent_exit(); show(app); let _ = app.emit("close-blocked", ()); }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show(app),
            _ => {}
        }));
    if let Err(e) = r {
        use std::io::Write;
        let _ = writeln!(std::io::stderr(), "Compuerta: {e}");
        std::process::exit(1);
    }
}
