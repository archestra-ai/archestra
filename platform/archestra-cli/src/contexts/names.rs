//! The names of contexts: what a person sees and types.
//!
//! A name is 1 to 63 characters, with no control character, no space at
//! its start or its end, and no `-` at its start (a command would read it
//! as an option). Two names that differ only in case are one name. The
//! default name of an address is its host in lower case, with `-<port>`
//! when the address has a port (`127.0.0.1-3611`), and other characters
//! replaced by `-`. A name in use gets `-2`, `-3`.

/// The longest name, in characters.
const MAX_LEN: usize = 63;

/// A name a person may give a context.
pub fn is_valid(name: &str) -> bool {
    let length = name.chars().count();
    (1..=MAX_LEN).contains(&length)
        && !name.chars().any(char::is_control)
        && !name.starts_with(char::is_whitespace)
        && !name.ends_with(char::is_whitespace)
        && !name.starts_with('-')
}

/// The two names are one: names are unique without regard to case.
pub fn same(a: &str, b: &str) -> bool {
    a == b || a.to_lowercase() == b.to_lowercase()
}

/// What a person may type for the context of `base_url` when they do not
/// know its name: the default name (`127.0.0.1-3611`), the host as an
/// address has it (`127.0.0.1:3611`), and the host alone.
pub fn of_address(base_url: &str) -> [String; 3] {
    let host = match reqwest::Url::parse(base_url) {
        Ok(url) => url.host_str().map(str::to_owned),
        Err(_) => None,
    };
    [
        base_of(base_url),
        super::host_of(base_url),
        host.unwrap_or_else(|| super::host_of(base_url)),
    ]
}

/// The default name of the context of `base_url`. `taken` says which names
/// other contexts have.
pub fn default_for(base_url: &str, taken: impl Fn(&str) -> bool) -> String {
    let base = base_of(base_url);
    if !taken(&base) {
        return base;
    }
    (2u32..)
        .map(|number| {
            let suffix = format!("-{number}");
            let mut stem = base.clone();
            stem.truncate(MAX_LEN - suffix.len());
            format!("{stem}{suffix}")
        })
        .find(|name| !taken(name))
        .unwrap_or(base)
}

/// What a window or a menu shows for the context `name` of `base_url`: the
/// name a person gave it, and for a default name the host as an address
/// has it (`127.0.0.1:3611`, where the name is `127.0.0.1-3611`). A command
/// takes the name.
pub fn shown(name: &str, base_url: &str) -> String {
    if name == base_of(base_url) {
        super::host_of(base_url)
    } else {
        name.to_owned()
    }
}

/// The host of the address, with its port, as a valid name.
fn base_of(base_url: &str) -> String {
    let host_and_port = match reqwest::Url::parse(base_url) {
        Ok(url) => match (url.host_str(), url.port()) {
            (Some(host), Some(port)) => format!("{host}-{port}"),
            (Some(host), None) => host.to_owned(),
            _ => base_url.to_owned(),
        },
        Err(_) => base_url.to_owned(),
    };
    let replaced: String = host_and_port
        .to_ascii_lowercase()
        .bytes()
        .map(|byte| if allowed(byte) { byte as char } else { '-' })
        .collect();
    // An IPv6 host starts with `[`: a name starts with a letter or a digit.
    let trimmed = replaced.trim_start_matches(|c: char| !c.is_ascii_alphanumeric());
    let mut name = trimmed.to_owned();
    name.truncate(MAX_LEN);
    if name.is_empty() {
        "archestra".to_owned()
    } else {
        name
    }
}

fn allowed(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_default_name_is_shown_as_the_host_of_the_address() {
        for (name, base_url, shown_as) in [
            ("127.0.0.1-3611", "http://127.0.0.1:3611", "127.0.0.1:3611"),
            (
                "acme.example.com",
                "https://acme.example.com",
                "acme.example.com",
            ),
            ("work", "http://127.0.0.1:3611", "work"),
            (
                "127.0.0.1-3611-2",
                "http://127.0.0.1:3611",
                "127.0.0.1-3611-2",
            ),
        ] {
            assert_eq!(shown(name, base_url), shown_as, "{name}");
        }
    }

    #[test]
    fn a_default_name_is_the_host_with_its_port() {
        let none = |_: &str| false;
        for (base_url, name) in [
            ("https://acme.example.com", "acme.example.com"),
            ("https://Acme.Example.com", "acme.example.com"),
            ("http://127.0.0.1:3611", "127.0.0.1-3611"),
            ("http://localhost:3000", "localhost-3000"),
            (
                "https://archestra.example.com:8443",
                "archestra.example.com-8443",
            ),
            ("http://[::1]:3000", "1--3000"),
            ("https://xn--bcher-kva.example", "xn--bcher-kva.example"),
        ] {
            let made = default_for(base_url, none);
            assert_eq!(made, name, "{base_url}");
            assert!(is_valid(&made), "{made}");
        }
        let long = format!("https://{}.example.com", "a".repeat(80));
        let made = default_for(&long, none);
        assert_eq!(made.len(), MAX_LEN);
        assert!(is_valid(&made));
    }

    #[test]
    fn a_name_in_use_gets_a_number() {
        let taken = ["acme.example.com", "acme.example.com-2"];
        assert_eq!(
            default_for("https://acme.example.com", |name| taken.contains(&name)),
            "acme.example.com-3"
        );
        assert_eq!(
            default_for("https://acme.example.com", |name| name
                == "acme.example.com"),
            "acme.example.com-2"
        );
        // A long name is cut to make room for the number.
        let long = format!("https://{}.example.com", "a".repeat(80));
        let first = default_for(&long, |_| false);
        let second = default_for(&long, |name| name == first);
        assert_eq!(second.len(), MAX_LEN);
        assert!(second.ends_with("-2"));
        assert!(is_valid(&second));
    }

    #[test]
    fn only_the_names_of_the_rule_are_valid() {
        for good in [
            "staging",
            "acme.example.com",
            "a",
            "127.0.0.1-3611",
            "my_team-2",
            "Staging",
            "My company",
            "ü",
            ".staging",
            "a/b",
            "127.0.0.1:3611",
            "a-",
        ] {
            assert!(is_valid(good), "{good}");
        }
        let too_long = "a".repeat(64);
        for bad in [
            "",
            " ",
            "-staging",
            " staging",
            "staging ",
            "\tstaging",
            "sta\nging",
            "sta\u{7f}ging",
            too_long.as_str(),
        ] {
            assert!(!is_valid(bad), "{bad:?}");
        }
        assert!(is_valid(&"a".repeat(63)));
        // The length is in characters, not in bytes.
        assert!(is_valid(&"ü".repeat(63)));
        assert!(!is_valid(&"ü".repeat(64)));
    }

    #[test]
    fn names_that_differ_only_in_case_are_one_name() {
        assert!(same("Staging", "staging"));
        assert!(same("ÜBER uns", "über uns"));
        assert!(same("a", "a"));
        assert!(!same("staging", "staging-2"));
        assert!(!same("my team", "my_team"));
    }

    #[test]
    fn an_address_is_known_by_its_default_name_and_its_host() {
        assert_eq!(
            of_address("http://127.0.0.1:3611"),
            ["127.0.0.1-3611", "127.0.0.1:3611", "127.0.0.1"]
        );
        assert_eq!(
            of_address("https://Acme.Example.com"),
            ["acme.example.com", "acme.example.com", "acme.example.com"]
        );
    }
}
