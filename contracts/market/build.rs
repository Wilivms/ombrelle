//! The market's tests deploy real option tokens: they need the
//! `option_token` WASM (its own workspace, soroban-sdk 28, DECISIONS E8).
//! Build it when it is missing or older than its sources, so a plain
//! `cargo test` works from a fresh clone. The contract itself does not embed it.
use std::{path::Path, process::Command, time::SystemTime};

fn newest(dir: &Path) -> SystemTime {
    let mut t = SystemTime::UNIX_EPOCH;
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        let m = if p.is_dir() { newest(&p) } else { e.metadata().and_then(|m| m.modified()).unwrap_or(t) };
        t = t.max(m);
    }
    t
}

fn main() {
    let token = Path::new(env!("CARGO_MANIFEST_DIR")).join("../option_token");
    let wasm = token.join("target/wasm32v1-none/release/option_token.wasm");
    println!("cargo:rerun-if-changed={}", token.join("src").display());
    println!("cargo:rerun-if-changed={}", token.join("Cargo.toml").display());
    println!("cargo:rerun-if-changed={}", wasm.display());
    let manifest = std::fs::metadata(token.join("Cargo.toml")).and_then(|m| m.modified());
    let src = newest(&token.join("src")).max(manifest.unwrap_or(SystemTime::UNIX_EPOCH));
    let built = std::fs::metadata(&wasm).and_then(|m| m.modified()).ok();
    if built.is_some_and(|b| b >= src) {
        return;
    }
    let status = Command::new(std::env::var("CARGO").unwrap_or_else(|_| "cargo".into()))
        .args(["build", "--release", "--target", "wasm32v1-none", "--manifest-path"])
        .arg(token.join("Cargo.toml"))
        .env_remove("CARGO_TARGET_DIR")
        .env_remove("CARGO_ENCODED_RUSTFLAGS")
        .env_remove("RUSTFLAGS")
        .status()
        .expect("cargo build of option_token");
    assert!(status.success(), "building contracts/option_token failed");
}
