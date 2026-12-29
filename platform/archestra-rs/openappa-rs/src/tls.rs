//! The process-wide rustls crypto provider for the OpenAPPA addon.

/// Installs aws-lc-rs, preferring the hybrid X25519MLKEM768 key exchange, as
/// the process default crypto provider.
///
/// OpenAPPA installs ring as the default (`appa_runtime::tls`), and every
/// reqwest client in this addon draws on the default: external services,
/// telemetry export and reporting. ring has no ML-KEM, so that traffic would be
/// open to "harvest now, decrypt later". Installing aws-lc-rs first wins: the
/// first install sticks and OpenAPPA's later install is a no-op. This workspace
/// already compiles aws-lc-rs, so this adds no toolchain.
///
/// Idempotent: a second call, or a race lost to another installer, leaves a
/// provider in place either way.
pub(crate) fn install_crypto_provider() {
    static INSTALLED: std::sync::Once = std::sync::Once::new();
    INSTALLED.call_once(|| {
        let _ = crypto_provider().install_default();
    });
}

/// The provider `install_crypto_provider` installs.
fn crypto_provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::aws_lc_rs::default_provider()
}

#[cfg(test)]
mod tests {
    use rustls::NamedGroup;

    // Checks the provider itself, not the process default: the default is
    // whichever provider a test in this binary installs first, and tests that
    // start OpenAPPA without this addon's entry point install ring.
    #[test]
    fn the_provider_offers_ml_kem_first() {
        let first = super::crypto_provider()
            .kx_groups
            .first()
            .map(|group| group.name())
            .expect("the provider offers key exchange groups");
        assert_eq!(first, NamedGroup::X25519MLKEM768);
    }
}
