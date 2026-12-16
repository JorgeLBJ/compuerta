fn main() {
    // Without this, a new icon is not embedded until something else changes.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
