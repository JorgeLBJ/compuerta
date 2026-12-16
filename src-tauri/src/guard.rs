//! The only place that decides whether a database may be replaced. The interface shows these
//! rules, but every restore goes through here whatever the interface sent.
use crate::model::{is_loopback, Config, Env, Kind};

/// What has to be typed before restoring into `dst`.
pub fn confirm_word(dst: &Env) -> &str {
    if dst.kind == Kind::Local && is_loopback(&dst.host) { "CONFIRMAR" } else { &dst.host }
}

pub fn check_destination(cfg: &Config, src: Option<&Env>, dst: &Env, confirm: &str) -> Result<(), String> {
    dst.validate()?;
    if !dst.dest { return Err(format!("{} está protegido y no permite restaurar", dst.name)); }
    if src.is_some_and(|s| s.same_database(dst)) { return Err("El origen y el destino son la misma base".into()); }
    // Another name for a protected production server, in any project, is still that server.
    if let Some(p) = cfg.projects.iter().flat_map(|p| &p.envs).find(|e| e.kind == Kind::Prod && !e.dest && e.id != dst.id && e.same_server(dst)) {
        return Err(format!("{} apunta al mismo servidor que {}, que está protegido", dst.name, p.name));
    }
    if confirm.trim() != confirm_word(dst) { return Err("La confirmación no coincide".into()); }
    Ok(())
}

/// Two names that lead to the same machine and port. Names that do not resolve now are not compared.
pub fn same_address(a: &Env, b: &Env) -> bool {
    use std::net::ToSocketAddrs;
    let ips = |e: &Env| -> Vec<_> { (e.host.trim().trim_matches(['[', ']']), e.port).to_socket_addrs().map(|i| i.map(|x| x.ip().to_canonical()).collect()).unwrap_or_default() };
    a.port == b.port && { let y = ips(b); ips(a).iter().any(|x| y.contains(x)) }
}

/// Catches a DNS alias of a protected production server. Slower than `check_destination`, so it runs once per job.
pub fn check_addresses(cfg: &Config, dst: &Env) -> Result<(), String> {
    match cfg.projects.iter().flat_map(|p| &p.envs).find(|e| e.kind == Kind::Prod && !e.dest && e.id != dst.id && same_address(e, dst)) {
        Some(p) => Err(format!("{} lleva al mismo servidor que {}, que está protegido", dst.name, p.name)),
        None => Ok(()),
    }
}

/// A protected production server stops being protected only by typing its host.
pub fn check_unprotect(old: &Env, unlock: Option<&str>) -> Result<(), String> {
    if old.kind == Kind::Prod && !old.dest && unlock.map(str::trim) != Some(old.host.as_str()) {
        return Err(format!("{} dejaría de estar protegido: hay que escribir su host, {}", old.name, old.host));
    }
    Ok(())
}

/// Production can only be opened as a destination, or stop being production, by typing its host.
pub fn check_save(old: Option<&Env>, new: &Env, unlock: Option<&str>) -> Result<(), String> {
    new.validate()?;
    // Changing the kind or the server of a protected entry leaves that server without protection.
    if let Some(o) = old.filter(|o| new.kind != Kind::Prod || !o.same_server(new)) { check_unprotect(o, unlock)?; }
    let typed = unlock.map(str::trim) == Some(new.host.as_str());
    let already = old.is_some_and(|o| o.kind == Kind::Prod && o.dest && o.same_server(new));
    if new.kind == Kind::Prod && new.dest && !already && !typed {
        return Err("Para permitir escribir en producción hay que escribir su host".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{sample, Project};
    fn cfg(envs: Vec<Env>) -> Config {
        Config { projects: vec![Project { id: "p".into(), name: "p".into(), folder: String::new(), log_tables: vec![], envs, agents: Default::default() }], ..Default::default() }
    }
    #[test]
    fn production_is_never_a_destination_by_default() {
        let prod = sample("prod", Kind::Prod, "prod.test", 5432);
        assert!(check_destination(&cfg(vec![prod.clone()]), None, &prod, "prod.test").unwrap_err().contains("protegido"));
    }
    #[test]
    fn an_alias_of_a_protected_production_server_is_refused() {
        let alias = sample("dev", Kind::Dev, "PROD.test.", 5432);
        let c = cfg(vec![sample("prod", Kind::Prod, "prod.test", 5432), alias.clone()]);
        assert!(check_destination(&c, None, &alias, &alias.host).unwrap_err().contains("mismo servidor"));
    }
    #[test]
    fn confirmation_word_depends_on_the_destination() {
        let (local, dev) = (sample("l", Kind::Local, "localhost", 5434), sample("d", Kind::Dev, "dev.test", 5432));
        let c = cfg(vec![local.clone(), dev.clone()]);
        assert!(check_destination(&c, None, &local, "CONFIRMAR").is_ok());
        assert!(check_destination(&c, None, &local, "confirmar").is_err());
        assert!(check_destination(&c, None, &dev, "CONFIRMAR").is_err());
        assert!(check_destination(&c, None, &dev, "dev.test").is_ok());
        // Calling a remote server "local" does not lower the bar.
        assert_eq!(confirm_word(&sample("x", Kind::Local, "dev.test", 1)), "dev.test");
    }
    #[test]
    fn source_and_destination_must_differ() {
        let (a, b) = (sample("a", Kind::Local, "localhost", 5434), sample("b", Kind::Local, "127.0.0.1", 5434));
        assert!(check_destination(&cfg(vec![a.clone(), b.clone()]), Some(&a), &b, "CONFIRMAR").is_err());
    }
    #[test]
    fn relabelling_production_needs_its_host_even_in_two_steps() {
        let prod = sample("p", Kind::Prod, "prod.test", 5432);
        for dest in [true, false] {
            let dev = Env { kind: Kind::Dev, dest, ..prod.clone() };
            assert!(check_save(Some(&prod), &dev, None).is_err());
            assert!(check_save(Some(&prod), &dev, Some("prod.test")).is_ok());
        }
        // Moving it away first and back later is the same thing in two saves.
        for kind in [Kind::Dev, Kind::Local, Kind::Prod] {
            for away in [Env { host: "other.test".into(), ..prod.clone() }, Env { port: 1, ..prod.clone() }] {
                let away = Env { kind, ..away };
                assert!(check_save(Some(&prod), &away, None).is_err());
                assert!(check_save(Some(&prod), &away, Some("other.test")).is_err());
                assert!(check_save(Some(&prod), &away, Some("prod.test")).is_ok());
            }
        }
        assert!(check_save(Some(&prod), &Env { name: "New name".into(), db: "x".into(), ..prod.clone() }, None).is_ok());
    }
    #[test]
    fn names_are_compared_by_address() {
        let (a, b) = (sample("p", Kind::Prod, "localhost", 5432), sample("d", Kind::Dev, "127.0.0.1", 5432));
        assert!(same_address(&a, &b) && !same_address(&a, &Env { port: 1, ..b.clone() }));
        assert!(check_addresses(&cfg(vec![a, b.clone()]), &b).is_err());
    }
    #[test]
    fn opening_production_needs_its_host_typed() {
        let closed = sample("p", Kind::Prod, "prod.test", 5432);
        let open = Env { dest: true, ..closed.clone() };
        assert!(check_save(Some(&closed), &open, None).is_err());
        assert!(check_save(Some(&closed), &open, Some("prod.test")).is_ok());
        assert!(check_save(Some(&open), &open, None).is_ok());
        assert!(check_save(Some(&open), &Env { host: "other.test".into(), ..open.clone() }, None).is_err());
        // Relabelling an open dev environment as production closes nothing by itself: it is refused.
        assert!(check_save(Some(&Env { kind: Kind::Dev, ..open.clone() }), &open, None).is_err());
    }
}
