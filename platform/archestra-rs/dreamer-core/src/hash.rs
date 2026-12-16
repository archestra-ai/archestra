//! SHA-256 as lowercase hex: the one hash of the Dreamer's content keys (entry `content_hash`,
//! Miner checkpoints, and the sink's fingerprints through `sink::Hasher`).

use sha2::{Digest, Sha256};

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Fields hashed together, each length-prefixed so no two field lists share an input.
pub(crate) fn fields_hash(fields: &[&str]) -> String {
    let mut bytes = Vec::new();
    for f in fields {
        bytes.extend_from_slice(&(f.len() as u64).to_le_bytes());
        bytes.extend_from_slice(f.as_bytes());
    }
    sha256_hex(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_ne!(fields_hash(&["ab", "c"]), fields_hash(&["a", "bc"]));
    }
}
