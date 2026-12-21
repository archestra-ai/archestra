//! A person as others read them: never their id or name, the same alias for the same person.

use serde::{Deserialize, Serialize};

use crate::hash::sha256_hex;

/// The first 6 hex digits of the SHA-256 of a user id: the Curator's evidence files name the
/// person `person-<alias>`, and an admin reads other people's names as `Person <alias>`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PersonAlias {
    /// `person-<6 hex>`, as the evidence files name the person.
    pub pseudonym: String,
    /// `Person <6 hex>`, as an admin reads another person's name.
    pub display_name: String,
}

impl PersonAlias {
    pub fn of(user_id: &str) -> Self {
        let hash = sha256_hex(user_id.as_bytes());
        let short = &hash[..6];
        Self {
            pseudonym: format!("person-{short}"),
            display_name: format!("Person {short}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Expected values from Node's `createHash("sha256")`, as the backend computed them.
    #[test]
    fn aliases_match_the_backend() {
        assert_eq!(
            PersonAlias::of("0190a1b2-user"),
            PersonAlias {
                pseudonym: "person-8d91f7".into(),
                display_name: "Person 8d91f7".into(),
            }
        );
        assert_eq!(
            PersonAlias::of("Łukasz Ćwik 日本"),
            PersonAlias {
                pseudonym: "person-e1f639".into(),
                display_name: "Person e1f639".into(),
            }
        );
    }
}
