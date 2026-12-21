//! The command line's contract: what a caller without the required flags gets.

use std::process::Command;

#[test]
fn every_missing_model_flag_is_named_in_one_usage_error() {
    let out = Command::new(env!("CARGO_BIN_EXE_nocturne-local"))
        .args(["--grouper-model", "some/model"])
        .env_remove("OPENROUTER_API_KEY")
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&out.stderr);
    let named = |flag: &str| stderr.lines().any(|l| l.trim_start().starts_with(flag));
    assert!(named("--miner-model"));
    assert!(named("--curator-model"));
    assert!(!named("--grouper-model"));
}

#[test]
fn a_decision_provider_with_no_default_model_needs_one_named() {
    let out = Command::new(env!("CARGO_BIN_EXE_nocturne-local"))
        .args([
            "--miner-model",
            "m",
            "--grouper-model",
            "g",
            "--curator-model",
            "c",
        ])
        .args(["--decision-provider", "openai"])
        .env("OPENROUTER_API_KEY", "k")
        .env("OPENAI_API_KEY", "k")
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("--decision-model"));
}
