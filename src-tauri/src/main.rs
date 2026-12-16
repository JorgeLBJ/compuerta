#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
fn main() {
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        if let Err(e) = compuerta_lib::mcp::serve() {
            eprintln!("Compuerta: {e}");
            std::process::exit(1);
        }
        return;
    }
    compuerta_lib::run()
}
