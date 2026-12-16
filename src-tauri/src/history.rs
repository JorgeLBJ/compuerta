//! Every run, in a local SQLite file.
use rusqlite::{params, Connection};
use serde::Serialize;
use std::path::Path;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String, pub at: String, pub src: String, pub dst: String, pub src_id: String, pub dst_id: String,
    pub file: String, pub bytes: u64, pub secs: f64, pub status: String, pub message: String,
    /// Only for agent requests: who asked and what.
    pub by: String, pub title: String,
}

pub struct History(Connection);
fn e(x: rusqlite::Error) -> String { format!("No se pudo usar el historial: {x}") }

impl History {
    pub fn open(path: &Path) -> Result<Self, String> {
        let c = Connection::open(path).map_err(e)?;
        c.busy_timeout(std::time::Duration::from_secs(5)).map_err(e)?; // the window and the agents write to the same file
        c.execute_batch("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, project TEXT NOT NULL, at TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL,
            src_id TEXT NOT NULL, dst_id TEXT NOT NULL, file TEXT NOT NULL, bytes INTEGER NOT NULL, secs REAL NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL, log TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS runs_project ON runs(project, at);
            CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, project TEXT NOT NULL, at TEXT NOT NULL, client TEXT NOT NULL, title TEXT NOT NULL, secs REAL NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL, log TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS agent_runs_project ON agent_runs(project, at);
            CREATE TABLE IF NOT EXISTS agent_live (pid INTEGER PRIMARY KEY, client TEXT NOT NULL, seen INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS agent_asks (id TEXT PRIMARY KEY, project TEXT NOT NULL, client TEXT NOT NULL, env TEXT NOT NULL, target TEXT NOT NULL, files TEXT NOT NULL, tested INTEGER NOT NULL, seen INTEGER NOT NULL, state TEXT NOT NULL);").map_err(e)?;
        Ok(History(c))
    }
    /// Runs left open by a crash or a power cut.
    pub fn close_interrupted(&self) -> Result<(), String> {
        self.0.execute("UPDATE runs SET status = 'fail', message = CASE WHEN dst <> '' THEN 'La app se cerró antes de terminar. El destino puede haber quedado incompleto' ELSE 'La app se cerró antes de terminar' END WHERE status = 'run'", []).map(|_| ()).map_err(e)
    }
    pub fn save(&self, project: &str, r: &Run, log: &str) -> Result<(), String> {
        self.0.execute("INSERT OR REPLACE INTO runs VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![r.id, project, r.at, r.src, r.dst, r.src_id, r.dst_id, r.file, r.bytes as i64, r.secs, r.status, r.message, log]).map(|_| ()).map_err(e)
    }
    pub fn list(&self, project: &str) -> Result<Vec<Run>, String> {
        let mut q = self.0.prepare("SELECT id, at, src, dst, src_id, dst_id, file, bytes, secs, status, message, '', '' FROM runs WHERE project = ?1 AND status <> 'run'
            UNION ALL SELECT id, at, '', '', '', '', '', 0, secs, status, message, client, title FROM agent_runs WHERE project = ?1 ORDER BY at DESC LIMIT 500").map_err(e)?;
        let rows = q.query_map([project], |r| Ok(Run { id: r.get(0)?, at: r.get(1)?, src: r.get(2)?, dst: r.get(3)?, src_id: r.get(4)?, dst_id: r.get(5)?, file: r.get(6)?,
            bytes: r.get::<_, i64>(7)? as u64, secs: r.get(8)?, status: r.get(9)?, message: r.get(10)?, by: r.get(11)?, title: r.get(12)? })).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }
    pub fn log(&self, id: &str) -> Result<String, String> { self.0.query_row("SELECT log FROM runs WHERE id = ?1 UNION ALL SELECT log FROM agent_runs WHERE id = ?1", [id], |r| r.get(0)).map_err(e) }

    /// Whether a transfer is replacing that environment now.
    pub fn being_replaced(&self, env: &str) -> Result<bool, String> {
        self.0.query_row("SELECT EXISTS (SELECT 1 FROM runs WHERE status = 'run' AND dst_id = ?1)", [env], |r| r.get(0)).map_err(e)
    }
    pub fn save_agent(&self, project: &str, r: &Run, log: &str) -> Result<(), String> {
        self.0.execute("INSERT INTO agent_runs VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)", params![r.id, project, r.at, r.by, r.title, r.secs, r.status, r.message, log]).map(|_| ()).map_err(e)
    }

    /// An agent says it is still there. Silence for a while means it left, however it ended.
    pub fn beat(&self, pid: u32, client: &str) -> Result<(), String> {
        self.0.execute("INSERT OR REPLACE INTO agent_live VALUES (?1, ?2, ?3)", params![pid, client, now()]).map(|_| ()).map_err(e)
    }
    pub fn leave(&self, pid: u32) { let _ = self.0.execute("DELETE FROM agent_live WHERE pid = ?1", [pid]); }
    pub fn live(&self) -> Result<Vec<String>, String> {
        self.0.execute("DELETE FROM agent_live WHERE seen < ?1", [now() - 25]).map_err(e)?;
        let mut q = self.0.prepare("SELECT DISTINCT client FROM agent_live ORDER BY client").map_err(e)?;
        let rows = q.query_map([], |r| r.get(0)).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn ask(&self, a: &Ask) -> Result<(), String> {
        self.0.execute("INSERT INTO agent_asks VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'wait')", params![a.id, a.project, a.client, a.env, a.target, serde_json::to_string(&a.files).map_err(|x| x.to_string())?, a.tested, now()]).map(|_| ()).map_err(e)
    }
    /// Keeps the request open and returns its state.
    pub fn ask_state(&self, id: &str) -> Result<String, String> {
        self.0.execute("UPDATE agent_asks SET seen = ?2 WHERE id = ?1", params![id, now()]).map_err(e)?;
        self.0.query_row("SELECT state FROM agent_asks WHERE id = ?1", [id], |r| r.get(0)).map_err(e)
    }
    pub fn close_ask(&self, id: &str) { let _ = self.0.execute("DELETE FROM agent_asks WHERE id = ?1", [id]); }
    /// Requests whose agent is still waiting for an answer.
    pub fn asks(&self) -> Result<Vec<Ask>, String> {
        self.0.execute("DELETE FROM agent_asks WHERE seen < ?1", [now() - 15]).map_err(e)?;
        let mut q = self.0.prepare("SELECT id, project, client, env, target, files, tested FROM agent_asks WHERE state = 'wait' ORDER BY rowid").map_err(e)?;
        let rows = q.query_map([], |r| Ok(Ask { id: r.get(0)?, project: r.get(1)?, client: r.get(2)?, env: r.get(3)?, target: r.get(4)?, files: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(), tested: r.get(6)? })).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }
    pub fn answer(&self, id: &str, yes: bool) -> Result<(), String> {
        let n = self.0.execute("UPDATE agent_asks SET state = ?2 WHERE id = ?1 AND state = 'wait' AND seen >= ?3", params![id, if yes { "yes" } else { "no" }, now() - 15]).map_err(e)?;
        if n == 1 { Ok(()) } else { Err("El agente ya no espera ese pedido. No se aplicó nada".into()) }
    }
}
fn now() -> i64 { chrono::Utc::now().timestamp() }

#[derive(Clone, Debug, Serialize, serde::Deserialize)]
pub struct Script { pub name: String, pub sql: String }

/// Scripts an agent wants to apply, waiting for the person.
#[derive(Clone, Debug, Serialize)]
pub struct Ask { pub id: String, pub project: String, pub client: String, pub env: String, pub target: String, pub files: Vec<Script>, pub tested: bool }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_runs_by_project_and_closes_interrupted_ones() {
        let d = tempfile::tempdir().unwrap();
        let h = History::open(&d.path().join("h.db")).unwrap();
        let r = Run { id: "1".into(), at: "2026-12-15T10:00:00Z".into(), src: "Prod".into(), dst: "Local".into(), src_id: "a".into(), dst_id: "b".into(), file: String::new(), bytes: 5, secs: 1.5, status: "run".into(), ..Run::default() };
        h.save("p", &r, "").unwrap();
        assert!(h.list("p").unwrap().is_empty());
        h.close_interrupted().unwrap();
        let l = h.list("p").unwrap();
        assert!(l[0].status == "fail" && l[0].message.contains("incompleto"));
        h.save("p", &Run { status: "ok".into(), ..r }, "line").unwrap();
        assert_eq!((h.list("p").unwrap().len(), h.list("q").unwrap().len(), h.log("1").unwrap().as_str()), (1, 0, "line"));
    }
    #[test]
    fn agent_requests_are_answered_once_and_listed_with_the_runs() {
        let d = tempfile::tempdir().unwrap();
        let (h, window) = (History::open(&d.path().join("h.db")).unwrap(), History::open(&d.path().join("h.db")).unwrap());
        let a = Ask { id: "a".into(), project: "p".into(), client: "c".into(), env: "Dev".into(), target: "h/db".into(), files: vec![Script { name: "1.sql".into(), sql: "SELECT 1".into() }], tested: true };
        h.ask(&a).unwrap();
        assert_eq!(window.asks().unwrap()[0].files[0].sql, "SELECT 1");
        assert_eq!(h.ask_state("a").unwrap(), "wait");
        window.answer("a", false).unwrap();
        assert!(window.answer("a", true).is_err() && h.ask_state("a").unwrap() == "no" && window.asks().unwrap().is_empty());
        h.close_ask("a");
        assert!(h.ask_state("a").is_err() && window.answer("a", true).is_err());
        h.beat(7, "Claude").unwrap();
        assert_eq!(window.live().unwrap(), ["Claude"]);
        h.leave(7);
        assert!(window.live().unwrap().is_empty());
        h.save_agent("p", &Run { id: "x".into(), at: "2026-12-15T10:00:00Z".into(), by: "Claude".into(), title: "Consulta en Dev".into(), status: "ok".into(), ..Run::default() }, "SELECT 1").unwrap();
        assert_eq!((window.list("p").unwrap()[0].by.as_str(), window.log("x").unwrap().as_str()), ("Claude", "SELECT 1"));
    }
}
