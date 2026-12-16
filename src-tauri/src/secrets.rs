//! Passwords: system keychain or `.env`. They go to the Postgres tools and nowhere else.
use crate::{envfile, model::{Env, Project, Store}};
use std::path::{Path, PathBuf};

pub trait Keychain: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, pw: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

pub struct System;
impl System {
    fn entry(account: &str) -> Result<keyring::Entry, String> { keyring::Entry::new("Compuerta", account).map_err(fail) }
}
fn fail(e: keyring::Error) -> String { format!("No se pudo usar el llavero del sistema: {e}") }
impl Keychain for System {
    fn get(&self, a: &str) -> Result<Option<String>, String> {
        match Self::entry(a)?.get_password() { Ok(p) => Ok(Some(p)), Err(keyring::Error::NoEntry) => Ok(None), Err(e) => Err(fail(e)) }
    }
    fn set(&self, a: &str, pw: &str) -> Result<(), String> { Self::entry(a)?.set_password(pw).map_err(fail) }
    fn delete(&self, a: &str) -> Result<(), String> {
        match Self::entry(a)?.delete_credential() { Ok(()) | Err(keyring::Error::NoEntry) => Ok(()), Err(e) => Err(fail(e)) }
    }
}

pub fn account(p: &str, e: &str) -> String { format!("{p}/{e}") }
pub fn env_path(folder: &Path, e: &Env) -> PathBuf { folder.join(e.env_file.trim()) }

pub fn read(k: &dyn Keychain, folder: &Path, project: &str, e: &Env) -> Result<Option<String>, String> {
    Ok(match e.store {
        Store::Keychain => k.get(&account(project, &e.id))?,
        Store::Env => match std::fs::read_to_string(env_path(folder, e)) {
            Ok(t) => envfile::get(&t, &e.env_var),
            Err(x) if x.kind() == std::io::ErrorKind::NotFound => None,
            Err(x) => return Err(format!("No se pudo leer {}: {x}", env_path(folder, e).display())),
        },
        Store::Ask => None,
    }.filter(|v| !v.is_empty()))
}

pub fn require(k: &dyn Keychain, folder: &Path, p: &Project, e: &Env) -> Result<String, String> {
    read(k, folder, &p.id, e)?.ok_or_else(|| format!("Falta la clave de {}", e.name))
}

/// Saves the password where the environment says, moving it from its previous place when no new one was typed.
pub fn save(k: &dyn Keychain, folder: &Path, project: &str, old: Option<&Env>, new: &mut Env, typed: Option<String>) -> Result<(), String> {
    let typed = typed.filter(|t| !t.is_empty());
    // A saved password belongs to the server and user it was saved for, and never follows an edit to another one.
    let moved = old.is_some_and(|o| !o.same_server(new) || o.user != new.user);
    let pw = match typed {
        Some(t) => Some(t),
        None if new.store == Store::Ask => None,
        // Whatever is found there was saved for the previous server, however the file is spelled.
        None if moved => {
            if read(k, folder, project, new)?.is_some() { return Err("Cambiaste el servidor o el usuario: escribe la clave otra vez".into()); }
            None
        }
        // A .env chosen now that already has the password wins over the previous place.
        None => match if new.store == Store::Env { read(k, folder, project, new)? } else { None } {
            Some(v) => Some(v),
            None => match old { Some(o) => read(k, folder, project, o)?, None => None },
        },
    };
    match new.store {
        Store::Keychain => if let Some(v) = &pw { k.set(&account(project, &new.id), v)?; },
        Store::Env => {
            let port = new.port.to_string();
            let mut pairs: Vec<(&str, &str)> = vec![];
            if new.env_full { pairs.extend([("DB_HOST", new.host.as_str()), ("DB_PORT", &port), ("DB_NAME", &new.db), ("DB_USER", &new.user)]); }
            if let Some(v) = &pw { pairs.push((&new.env_var, v)); }
            if !pairs.is_empty() { envfile::update(&env_path(folder, new), &pairs)?; }
        }
        Store::Ask => {}
    }
    if new.store != Store::Keychain || pw.is_none() { k.delete(&account(project, &new.id))?; }
    new.has_pw = new.store != Store::Ask && pw.is_some();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{sample, Kind};
    use std::{collections::HashMap, sync::Mutex};
    #[derive(Default)]
    struct Fake(Mutex<HashMap<String, String>>);
    impl Keychain for Fake {
        fn get(&self, a: &str) -> Result<Option<String>, String> { Ok(self.0.lock().unwrap().get(a).cloned()) }
        fn set(&self, a: &str, p: &str) -> Result<(), String> { self.0.lock().unwrap().insert(a.into(), p.into()); Ok(()) }
        fn delete(&self, a: &str) -> Result<(), String> { self.0.lock().unwrap().remove(a); Ok(()) }
    }
    #[test]
    fn a_saved_password_never_follows_an_edit_to_another_server_or_user() {
        let (k, d) = (Fake::default(), tempfile::tempdir().unwrap());
        for store in [Store::Keychain, Store::Env] {
            let mut a = Env { store, env_file: "a.env".into(), env_var: "PW".into(), ..sample("dev", Kind::Dev, "h", 1) };
            save(&k, d.path(), "p", None, &mut a, Some("s3cret".into())).unwrap();
            for b in [Env { host: "x".into(), ..a.clone() }, Env { port: 2, ..a.clone() }, Env { user: "u".into(), ..a.clone() }] {
                assert!(save(&k, d.path(), "p", Some(&a), &mut b.clone(), None).is_err());
                // Changing the place at the same time does not carry it over either.
                let other = if store == Store::Env { Store::Keychain } else { Store::Env };
                let mut c = Env { store: other, env_file: "b.env".into(), ..b.clone() };
                save(&k, d.path(), "p", Some(&a), &mut c, None).unwrap();
                assert!(!c.has_pw && read(&k, d.path(), "p", &c).unwrap().is_none());
                save(&k, d.path(), "p", None, &mut a, Some("s3cret".into())).unwrap();
            }
            if store == Store::Env {
                for f in ["sub/../a.env", "./a.env", "A.ENV"] {
                    std::fs::create_dir_all(d.path().join("sub")).unwrap();
                    let mut b = Env { host: "x".into(), env_file: f.into(), ..a.clone() };
                    // Refused where the spelling reaches the same file, and empty where it does not.
                    assert!(save(&k, d.path(), "p", Some(&a), &mut b, None).is_err() || !b.has_pw, "{f}");
                }
            }
            let mut same = Env { name: "Other name".into(), ..a.clone() };
            save(&k, d.path(), "p", Some(&a), &mut same, None).unwrap();
            assert!(same.has_pw);
        }
    }
    #[test]
    fn the_password_follows_the_chosen_place() {
        let (k, d) = (Fake::default(), tempfile::tempdir().unwrap());
        let mut a = Env { store: Store::Keychain, env_file: "dev.env".into(), env_var: "DEV_DB_PASSWORD".into(), ..sample("dev", Kind::Dev, "h", 1) };
        save(&k, d.path(), "p", None, &mut a, Some("s3cret".into())).unwrap();
        assert!(a.has_pw && k.get("p/dev").unwrap().is_some());

        std::fs::write(d.path().join("dev.env"), "KEEP=1\n").unwrap();
        let mut b = Env { store: Store::Env, env_full: true, ..a.clone() };
        save(&k, d.path(), "p", Some(&a), &mut b, None).unwrap();
        let text = std::fs::read_to_string(d.path().join("dev.env")).unwrap();
        assert_eq!(text, "KEEP=1\nDB_HOST=h\nDB_PORT=1\nDB_NAME=app\nDB_USER=postgres\nDEV_DB_PASSWORD=s3cret\n");
        assert_eq!(k.get("p/dev").unwrap(), None);

        let mut c = Env { store: Store::Ask, ..b.clone() };
        save(&k, d.path(), "p", Some(&b), &mut c, None).unwrap();
        assert!(!c.has_pw && read(&k, d.path(), "p", &c).unwrap().is_none());
    }
}
