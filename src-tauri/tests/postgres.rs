//! Runs the real tools against throwaway containers: `npm run test:pg` (needs Docker).
use compuerta_lib::{
    app::App,
    job::{Event, Mode, Request},
    model::{Env, Kind, Project, Ssl, Store},
    secrets::Keychain,
};
use std::{cell::Cell, collections::HashMap, path::Path, process::Command, thread, time::Duration};

const PW: &str = "s3cret 'x'";
struct NoKeys;
impl Keychain for NoKeys {
    fn get(&self, _: &str) -> Result<Option<String>, String> { Ok(None) }
    fn set(&self, _: &str, _: &str) -> Result<(), String> { Ok(()) }
    fn delete(&self, _: &str) -> Result<(), String> { Ok(()) }
}

struct Server { name: String, port: u16 }
impl Server {
    fn start(image: &str, port: u16) -> Self {
        let name = format!("compuerta-test-{port}");
        let _ = Command::new("docker").args(["rm", "-fv", &name]).output();
        let ok = Command::new("docker").args(["run", "-d", "--name", &name, "-e", &format!("POSTGRES_PASSWORD={PW}"), "-p", &format!("127.0.0.1:{port}:5432"), image]).output().unwrap();
        assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
        let s = Server { name, port };
        for _ in 0..90 {
            // The image restarts once while initialising; only the final server listens on TCP.
            if Command::new("docker").args(["exec", &s.name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).output().unwrap().status.success() { return s; }
            thread::sleep(Duration::from_millis(500));
        }
        panic!("{} did not start", s.name)
    }
    fn sql(&self, db: &str, q: &str) -> String {
        let o = Command::new("docker").args(["exec", &self.name, "psql", "-U", "postgres", "-d", db, "-qtAX", "-v", "ON_ERROR_STOP=1", "-c", q]).output().unwrap();
        assert!(o.status.success(), "{q}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().into()
    }
}
impl Drop for Server { fn drop(&mut self) { let _ = Command::new("docker").args(["rm", "-fv", &self.name]).output(); } }

fn env(name: &str, kind: Kind, port: u16, db: &str) -> Env {
    Env { id: String::new(), name: name.into(), kind, host: "localhost".into(), port, db: db.into(), user: "postgres".into(), ssl: Ssl::Disable, store: Store::Ask,
        env_file: String::new(), env_var: String::new(), env_full: false, vpn: false, dest: kind != Kind::Prod, has_pw: false }
}
fn partials(d: &Path) -> usize { std::fs::read_dir(d).into_iter().flatten().flatten().filter(|f| f.file_name().to_string_lossy().ends_with(".partial")).count() }

#[test]
#[ignore]
fn backs_up_and_restores_real_databases() {
    let (a, b) = (Server::start("postgres:16-alpine", 56431), Server::start("postgres:17-alpine", 56432));
    a.sql("postgres", "CREATE DATABASE shop");
    a.sql("shop", "CREATE EXTENSION \"uuid-ossp\"; CREATE SCHEMA app; CREATE TABLE app.users(id int primary key, name text); INSERT INTO app.users SELECT g, 'ñ' || g FROM generate_series(1,5000) g;
        CREATE TABLE app.\"Mixed Case\"(x int); INSERT INTO app.\"Mixed Case\" VALUES (1); CREATE TABLE app.audit(m text); INSERT INTO app.audit SELECT repeat('x', 100) FROM generate_series(1,1000);");
    b.sql("postgres", "CREATE DATABASE shop");
    b.sql("postgres", "CREATE ROLE svc LOGIN");
    b.sql("shop", "CREATE TABLE only_here(x int); INSERT INTO only_here VALUES (7)");

    let tmp = tempfile::tempdir().unwrap();
    let dumps = tmp.path().join("my dumps ñ");
    let app = App::open(tmp.path().join("cfg"), tmp.path().into(), Box::new(NoKeys)).unwrap();
    let p = app.save_project(Project { id: String::new(), name: "Shop".into(), folder: dumps.display().to_string(), log_tables: vec!["app.audit".into()], envs: vec![], agents: Default::default() }).unwrap();
    let add = |e: Env| app.save_env(&p, e, None, None).unwrap();
    let (dev, local) = (add(env("Dev", Kind::Dev, a.port, "shop")), add(env("Local", Kind::Local, b.port, "shop")));
    let passwords: HashMap<String, String> = [&dev, &local].into_iter().map(|i| (i.clone(), PW.to_string())).collect();
    let req = |mode, src: &str, dst: &str| Request { project: p.clone(), mode, src: src.into(), dst: dst.into(), dump: String::new(), logs: false, keep: false, jobs: 2, grant: String::new(), confirm: "CONFIRMAR".into(), passwords: passwords.clone() };
    let untouched = || assert_eq!(b.sql("shop", "SELECT x FROM only_here"), "7");
    let quiet = |_: Event| {};

    // Refusals never touch the destination.
    let r = app.run(Request { confirm: "confirmar".into(), ..req(Mode::Both, &dev, &local) }, &quiet).unwrap();
    assert!(r.status == "fail" && r.message.contains("confirmación") && r.message.contains("no se tocó"), "{r:?}");
    let r = app.run(Request { passwords: HashMap::from([(dev.clone(), "bad".into()), (local.clone(), PW.into())]), ..req(Mode::Both, &dev, &local) }, &quiet).unwrap();
    assert!(r.status == "fail" && r.message.contains("clave no son correctos"), "{r:?}");
    let r = app.run(Request { grant: "ghost".into(), ..req(Mode::Both, &dev, &local) }, &quiet).unwrap();
    assert!(r.message.contains("no existe el usuario ghost"), "{r:?}");
    untouched();
    for d in app.dumps(&p).unwrap() { std::fs::remove_file(dumps.join(d.name)).unwrap(); }

    // Backup only.
    let (top, tables) = (Cell::new(0.0), Cell::new(0));
    let r = app.run(req(Mode::Backup, &dev, ""), &|e| match e {
        Event::Progress { pct, .. } => { assert!(pct >= top.get() - 0.001, "progress went back: {pct} < {}", top.get()); top.set(pct); }
        Event::Log { line } => if line.contains("dumping contents of table") { tables.set(tables.get() + 1) },
    }).unwrap();
    assert!(r.status == "ok" && r.bytes > 0 && top.get() > 90.0 && tables.get() == 2, "{r:?} {} {}", top.get(), tables.get());
    assert_eq!((app.dumps(&p).unwrap().len(), partials(&dumps)), (1, 0));
    untouched();

    // Restoring that same file, twice, without a new backup.
    for _ in 0..2 {
        let items = Cell::new(0);
        let r2 = app.run(Request { dump: r.file.clone(), grant: "svc".into(), ..req(Mode::Restore, "", &local) }, &|e| if let Event::Progress { phase: "restore", .. } = e { items.set(items.get() + 1) }).unwrap();
        assert!(r2.status == "ok" && items.get() > 2, "{r2:?} {}", app.run_log(&r2.id).unwrap());
    }
    assert_eq!(b.sql("shop", "SELECT count(*) || max(name) FROM app.users"), "5000ñ999");
    assert_eq!(b.sql("shop", "SELECT count(*) FROM app.audit"), "0");
    assert_eq!(b.sql("shop", "SELECT x FROM app.\"Mixed Case\""), "1");
    assert_eq!(b.sql("shop", "SELECT to_regclass('only_here') IS NULL"), "t");
    assert_eq!(b.sql("shop", "SELECT has_table_privilege('svc', 'app.users', 'INSERT')"), "t");

    // A file cut in half is refused before touching the destination.
    b.sql("shop", "CREATE TABLE precious(x int); INSERT INTO precious VALUES (7)");
    let whole = std::fs::read(dumps.join(&r.file)).unwrap();
    std::fs::write(dumps.join("cut.dump"), &whole[..whole.len() / 2]).unwrap();
    let c = app.run(Request { dump: "cut.dump".into(), ..req(Mode::Restore, "", &local) }, &quiet).unwrap();
    assert!(c.status == "fail" && c.message.contains("dañado o incompleto") && c.message.contains("no se tocó"), "{c:?}");
    assert_eq!(b.sql("shop", "SELECT x FROM precious"), "7");
    std::fs::remove_file(dumps.join("cut.dump")).unwrap();

    // Keeping what only exists in the destination, with the log data this time.
    b.sql("shop", "CREATE TABLE only_here(x int); INSERT INTO only_here VALUES (7)");
    let r = app.run(Request { logs: true, keep: true, ..req(Mode::Both, &dev, &local) }, &quiet).unwrap();
    assert!(r.status == "ok", "{r:?}");
    untouched();
    assert_eq!(b.sql("shop", "SELECT count(*) FROM app.audit"), "1000");

    // Tools newer than the server print one harmless error per worker, and their lines get mixed.
    a.sql("postgres", "CREATE DATABASE copies");
    let many = add(env("Copies", Kind::Local, a.port, "copies"));
    a.sql("shop", "CREATE SCHEMA many; DO $$ BEGIN FOR i IN 1..30 LOOP EXECUTE format('CREATE TABLE many.t%s(id serial primary key)', i); END LOOP; END $$");
    let small = app.run(Request { logs: true, ..req(Mode::Backup, &dev, "") }, &quiet).unwrap();
    for i in 0..15 {
        let r = app.run(Request { dump: small.file.clone(), jobs: 8, passwords: HashMap::from([(many.clone(), PW.into())]), ..req(Mode::Restore, "", &many) }, &quiet).unwrap();
        assert!(r.status == "ok", "attempt {i}: {r:?}");
    }
    app.delete_env(&p, &many, None).unwrap();

    // A newer source than the destination is refused before dumping.
    let (dev17, local16) = (add(env("Dev17", Kind::Dev, b.port, "shop")), add(env("Local16", Kind::Local, a.port, "shop")));
    let pws: HashMap<String, String> = [&dev17, &local16].into_iter().map(|i| (i.clone(), PW.to_string())).collect();
    let before = app.dumps(&p).unwrap().len();
    let r = app.run(Request { passwords: pws, ..req(Mode::Both, &dev17, &local16) }, &quiet).unwrap();
    assert!(r.message.contains("Postgres 16") && r.message.contains("no se tocó") && app.dumps(&p).unwrap().len() == before, "{r:?}");
    assert_eq!(a.sql("shop", "SELECT count(*) FROM app.users"), "5000");

    // Production cannot receive data, and neither can another name for the same server.
    let prod = add(env("Prod", Kind::Prod, b.port, "shop"));
    for d in [&prod, &local] {
        let r = app.run(Request { confirm: if d == &prod { "localhost" } else { "CONFIRMAR" }.into(), ..req(Mode::Both, &dev, d) }, &quiet).unwrap();
        assert!(r.status == "fail" && r.message.contains("protegido"), "{r:?}");
    }
    untouched();
    assert!(app.delete_env(&p, &prod, None).is_err());
    app.delete_env(&p, &prod, Some("localhost".into())).unwrap();

    // Cancelling a backup leaves no file behind, and the app can work again.
    a.sql("shop", "CREATE TABLE app.big AS SELECT g, md5(g::text) || md5((g+1)::text) AS h FROM generate_series(1, 1500000) g");
    let n = app.dumps(&p).unwrap().len();
    let r = app.run(req(Mode::Backup, &dev, ""), &|e| if let Event::Progress { phase: "dump", .. } = e { app.cancel() }).unwrap();
    assert_eq!((r.status.as_str(), app.dumps(&p).unwrap().len(), partials(&dumps)), ("cancel", n, 0));
    assert!(!app.busy());

    // Cancelling halfway through a restore says the destination is incomplete.
    let r = app.run(req(Mode::Both, &dev, &local), &|e| if let Event::Progress { phase: "restore", .. } = e { app.cancel() }).unwrap();
    assert!(r.status == "cancel" && r.message.contains("incompleta"), "{r:?}");

    let all = app.history(&p).unwrap();
    assert!(all.len() >= 10 && all.iter().all(|h| !app.run_log(&h.id).unwrap().contains(PW)));
    assert!(!std::fs::read_to_string(tmp.path().join("cfg/config.json")).unwrap().contains(PW));
}
