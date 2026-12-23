//! Battery packages as the host sees them: the ones bundled with the pinned
//! OpenAPPA checkout, and the ones an organization uploads, both read through the
//! same package validation the marketplace applies.
use crate::policy::{acts_for_principal, policy_entries, routed_annotators, variables};
use appa_package::{BatteryTarget, Package, Role, bundled_batteries, validate_package};
use appa_runtime_api::CanonicalTool;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Component,
    sync::OnceLock,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BatteryFile {
    pub path: String,
    pub text: String,
}

/// One `[externals.<kind>.<name>]` binding a battery runs as a command, with the
/// provider variables the command reads: those everyone shares, and those of the
/// person the session acts for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HelperExternal {
    pub kind: String,
    pub name: String,
    pub command: Vec<String>,
    pub token_env: Vec<String>,
    pub principal_token_env: Vec<String>,
    /// The one of `token_env` that serves a person without a credential of their own.
    pub principal_token_fallback: Option<String>,
    /// Whether the command acts for the session principal, with or without their credential.
    pub principal: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CredentialNote {
    pub variable: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BatteryInfo {
    pub name: String,
    pub description: String,
    pub namespaces: Vec<String>,
    pub annotators: Vec<String>,
    /// The annotators its own tool rules route calls to.
    pub routed_annotators: Vec<String>,
    /// The base policy: all a deployment without a target composes.
    pub base: String,
    pub helpers: Vec<String>,
    pub credentials: Vec<String>,
    pub externals: Vec<HelperExternal>,
    pub benefit: Option<String>,
    pub setup: Option<String>,
    /// What the battery calls the variables it reads, for the person who supplies them.
    pub credential_notes: Vec<CredentialNote>,
    pub files: Vec<BatteryFile>,
    /// What a multi-user deployment composes, when the battery declares targets.
    pub multi_user: Option<BatteryTargetInfo>,
}

/// A battery deployed for its multi-user target: the target policy, composed before
/// the base, and what the two declare and read together.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BatteryTargetInfo {
    pub policy: String,
    pub credentials: Vec<String>,
    /// The variables the target policy itself reads, without the base's.
    pub target_credentials: Vec<String>,
    /// The `credentials` the battery works without.
    pub optional_credentials: Vec<String>,
    /// The variables each person supplies their own value for, apart from `credentials`.
    pub principal_credentials: Vec<String>,
    /// The `credentials` variable that serves a person who supplied no value of their own,
    /// by the variable of `principal_credentials`.
    pub principal_fallbacks: BTreeMap<String, String>,
    pub externals: Vec<HelperExternal>,
    pub annotators: Vec<String>,
    pub routed_annotators: Vec<String>,
    pub setup: Option<String>,
}

/// Every bundled battery this host serves, inspected once per process.
/// A bundle that fails validation is an error naming that battery, not a panic.
pub(crate) fn bundled() -> Result<&'static [BatteryInfo], String> {
    static BUNDLED: OnceLock<Result<Vec<BatteryInfo>, String>> = OnceLock::new();
    match BUNDLED.get_or_init(load_bundled) {
        Ok(batteries) => Ok(batteries),
        Err(error) => Err(error.clone()),
    }
}

fn load_bundled() -> Result<Vec<BatteryInfo>, String> {
    bundled_batteries()
        .iter()
        .filter(|battery| match battery.manifest() {
            Ok(package) => match &package.role {
                // Never deploy a single-user target with a shared credential.
                Role::Battery(declared) if !declared.targets.supports(BatteryTarget::MultiUser) => {
                    false
                }
                Role::Battery(declared) => {
                    let document = |path: &str| {
                        battery
                            .file(path)
                            .and_then(|policy| toml::from_str::<toml::Table>(policy).ok())
                    };
                    let target = declared
                        .targets
                        .policies()
                        .and_then(|targets| document(targets.multi_user.policy.as_str()));
                    document(declared.base.as_str()).is_none_or(|base| {
                        serves_this_host(
                            battery.name,
                            PackageOrigin::Bundled,
                            &base,
                            target.as_ref(),
                        )
                    })
                }
                Role::Plugin(_) => false,
            },
            Err(_) => true,
        })
        .map(|battery| {
            let files = battery
                .files
                .iter()
                .map(|file| BatteryFile {
                    path: file.path.to_owned(),
                    text: file.text.to_owned(),
                })
                .collect::<Vec<_>>();
            inspect(&files, PackageOrigin::Bundled).map_err(|error| {
                format!(
                    "bundled battery {} does not validate: {error}",
                    battery.name
                )
            })
        })
        .collect()
}

/// Where a package comes from: bundled with the pinned OpenAPPA checkout, or uploaded
/// by an organization. Only a bundled package can be one this host rebinds by name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PackageOrigin {
    Bundled,
    Uploaded,
}

/// Bundled batteries written for another host's own tools that this host serves
/// anyway: `coding` names canonical tools that `claude-code`'s tool map binds to
/// Claude Code's built-ins, and a root's `[aliases] host` table rebinds those onto
/// the client built-ins Archestra derives as `host/archestra/<name>`.
const HOST_ALIASED_BATTERIES: &[&str] = &["coding", "claude-code"];

/// The package `files` make, checked as the marketplace checks one.
pub(crate) fn validated(files: &[BatteryFile]) -> Result<Package, String> {
    let dir = tempfile::tempdir().map_err(|error| error.to_string())?;
    for file in files {
        let relative = std::path::Path::new(&file.path);
        if relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|component| matches!(component, Component::Normal(_)))
        {
            return Err(format!(
                "package file path {:?} is not a relative path",
                file.path
            ));
        }
        let target = dir.path().join(relative);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        std::fs::write(&target, &file.text).map_err(|error| error.to_string())?;
    }
    validate_package(dir.path()).map_err(|error| {
        // An error names the file by where the scratch copy is, which says nothing to a reader.
        let scratch = dir.path().canonicalize().unwrap_or_default();
        [scratch.as_path(), dir.path()]
            .iter()
            .fold(error.to_string(), |text, folder| {
                text.replace(&format!("{}/", folder.display()), "")
            })
    })
}

/// Validate a battery package from its files and read what the host needs from it.
/// Runs the marketplace's own package validation on a scratch copy, so an uploaded
/// package passes exactly the checks a bundled one passed.
pub(crate) fn inspect(files: &[BatteryFile], origin: PackageOrigin) -> Result<BatteryInfo, String> {
    let package = validated(files)?;
    let Role::Battery(battery) = &package.role else {
        return Err(format!(
            "package {} is a plugin, not a battery",
            package.name
        ));
    };
    let policy = |path: &str| -> Result<(String, toml::Table), String> {
        let text = files
            .iter()
            .find(|file| file.path == path)
            .map(|file| file.text.clone())
            .ok_or_else(|| {
                format!(
                    "battery {} names a policy file {path} it does not carry",
                    package.name
                )
            })?;
        let document = toml::from_str(&text).map_err(|error| error.to_string())?;
        Ok((text, document))
    };
    if !battery.targets.supports(BatteryTarget::MultiUser) {
        return Err(format!(
            "battery {} does not list the multi-user target, and this host serves many people",
            package.name
        ));
    }
    let (base, document) = policy(battery.base.as_str())?;
    let target = battery
        .targets
        .policies()
        .map(|targets| policy(targets.multi_user.policy.as_str()))
        .transpose()?;
    let target_document = target.as_ref().map(|(_, document)| document);
    if !serves_this_host(package.name.as_str(), origin, &document, target_document) {
        return Err(format!(
            "battery {} governs no MCP tool and is not an annotator-only battery, so this host has nothing for it to govern",
            package.name
        ));
    }
    // The manifest defaults a battery's namespace to its own name, and can name one
    // only its single-user target rules. A namespace without a tool rule in the
    // policies deployed here governs no MCP server, so no server alias points it
    // anywhere.
    let ruled = ruled_namespaces(std::iter::once(&document).chain(target_document));
    let externals = helper_externals(&document)?;
    // The host reads who acts for a person from the multi-user file. In the base, nobody would be
    // told that the script gets their key, and the limits below would not apply.
    if let Some(external) = externals
        .iter()
        .find(|external| external.principal || !external.principal_token_env.is_empty())
    {
        return Err(format!(
            "battery {}: {} acts for each person, so it belongs in the policy file of [battery.targets.multi-user], not in {}",
            package.name, external.name, battery.base
        ));
    }
    if let Some((_, target)) = &target {
        let personal = helper_externals(target)?
            .into_iter()
            .filter(|external| !external.principal_token_env.is_empty())
            .collect::<Vec<_>>();
        if let Some(external) = personal
            .iter()
            .find(|external| external.principal_token_env.len() > 1)
        {
            return Err(format!(
                "battery {}: {} asks each person for more than one key, and a person's connection to an MCP server holds one",
                package.name, external.name
            ));
        }
        if ruled.is_empty() && !personal.is_empty() {
            return Err(format!(
                "battery {} asks for each person's own key but has no rule for an MCP server's tools, and the key comes from their connection to that server",
                package.name
            ));
        }
    }
    let multi_user = match target {
        None => None,
        Some((policy, target)) => Some(BatteryTargetInfo {
            target_credentials: battery
                .targets
                .policies()
                .map(|targets| targets.multi_user.credentials.clone())
                .unwrap_or_default(),
            externals: [helper_externals(&target)?, externals.clone()].concat(),
            annotators: [annotator_names(&target), annotator_names(&document)].concat(),
            routed_annotators: [routed_annotators(&target), routed_annotators(&document)]
                .concat()
                .into_iter()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect(),
            credentials: battery
                .credentials_for(BatteryTarget::MultiUser)
                .into_iter()
                .map(str::to_owned)
                .collect(),
            optional_credentials: battery
                .optional_credentials_for(BatteryTarget::MultiUser)
                .to_vec(),
            principal_credentials: battery
                .principal_credentials_for(BatteryTarget::MultiUser)
                .into_iter()
                .map(str::to_owned)
                .collect(),
            principal_fallbacks: battery
                .principal_credentials_for(BatteryTarget::MultiUser)
                .into_iter()
                .filter_map(|own| {
                    let shared = battery.principal_fallback_for(BatteryTarget::MultiUser, own)?;
                    Some((own.to_owned(), shared.to_owned()))
                })
                .collect(),
            setup: setup_text(battery.setup_steps(BatteryTarget::MultiUser)),
            policy,
        }),
    };
    Ok(BatteryInfo {
        name: package.name.to_string(),
        description: package.description.clone(),
        namespaces: battery
            .namespaces
            .iter()
            .map(ToString::to_string)
            .filter(|namespace| ruled.contains(namespace))
            .collect(),
        annotators: annotator_names(&document),
        routed_annotators: routed_annotators(&document),
        externals,
        base,
        helpers: battery.helpers.iter().map(ToString::to_string).collect(),
        credentials: battery.credentials.clone(),
        benefit: battery.benefit.clone(),
        setup: setup_text(&battery.setup),
        credential_notes: battery
            .credential_notes
            .iter()
            .map(|(variable, note)| CredentialNote {
                variable: variable.clone(),
                label: note.label.clone(),
                description: note.description.clone(),
            })
            .collect(),
        files: files.to_vec(),
        multi_user,
    })
}

/// The host reads setup steps as one line each, joined; none is no setup.
fn setup_text(steps: &[String]) -> Option<String> {
    (!steps.is_empty()).then(|| steps.join("\n"))
}

/// Whether a battery has anything to say under this host: a rule names an MCP tool,
/// it declares no tool rule and only annotators, which a root rule routes a tool to
/// by name, or it is a bundled battery this host rebinds onto its client built-ins.
/// Any other battery written for another host's own tools composes but never matches
/// here, so it is not offered. A multi-user target is read together with its base,
/// as the two deploy.
fn serves_this_host(
    name: &str,
    origin: PackageOrigin,
    base: &toml::Table,
    target: Option<&toml::Table>,
) -> bool {
    let documents = || std::iter::once(base).chain(target);
    let rebound = match origin {
        PackageOrigin::Bundled => HOST_ALIASED_BATTERIES.contains(&name),
        PackageOrigin::Uploaded => false,
    };
    let has_rules = documents().any(|document| !policy_entries(document, "tool").is_empty());
    rebound
        || governs_mcp_tools(documents())
        || (!has_rules && documents().any(|document| !annotator_names(document).is_empty()))
}

/// The MCP namespaces the documents' tool rules name.
fn ruled_namespaces<'a>(documents: impl Iterator<Item = &'a toml::Table>) -> BTreeSet<String> {
    documents
        .flat_map(|document| policy_entries(document, "tool"))
        .filter_map(|rule| rule.get("name")?.as_str()?.strip_prefix("mcp/"))
        .filter_map(|tool| tool.split('/').next())
        .map(str::to_owned)
        .collect()
}

/// Whether any of `documents` has a tool rule naming an MCP tool.
fn governs_mcp_tools<'a>(mut documents: impl Iterator<Item = &'a toml::Table>) -> bool {
    documents.any(|document| {
        policy_entries(document, "tool").iter().any(|rule| {
            rule.get("name")
                .and_then(toml::Value::as_str)
                .is_some_and(governs_an_mcp_tool)
        })
    })
}

fn annotator_names(document: &toml::Table) -> Vec<String> {
    policy_entries(document, "annotator")
        .iter()
        .filter_map(|annotator| annotator.get("name").and_then(toml::Value::as_str))
        .map(str::to_owned)
        .collect()
}

/// Whether a rule's name before its selector, as the runtime reads it, is a canonical
/// `mcp/<catalog>/<tool>` identity. The marketplace keeps every battery rule inside the
/// namespaces it declares, so a wildcard never reaches here.
fn governs_an_mcp_tool(name: &str) -> bool {
    let bare = name.split_once('(').map_or(name, |(bare, _)| bare);
    CanonicalTool::parse(bare).is_ok_and(|tool| tool.as_str().starts_with("mcp/"))
}

fn helper_externals(document: &toml::Table) -> Result<Vec<HelperExternal>, String> {
    crate::policy::refuse_host_variables(document)?;
    crate::policy::refuse_url_externals(document)?;
    let mut externals: Vec<HelperExternal> = Vec::new();
    for (kind, name, entry) in crate::policy::external_bindings(document) {
        let Some(command) = entry.get("command").and_then(toml::Value::as_array) else {
            continue;
        };
        // The same name may serve two kinds. The consult body names the kind,
        // and the helper bridge uses that to pick the command. The same kind
        // and name twice is still one binding pretending to be two.
        if externals
            .iter()
            .any(|external| external.kind == kind && external.name == name)
        {
            return Err(format!(
                "external {name:?} is declared twice under {kind}; a kind names each helper once"
            ));
        }
        externals.push(HelperExternal {
            kind: kind.to_owned(),
            name: name.to_owned(),
            command: command
                .iter()
                .filter_map(toml::Value::as_str)
                .map(str::to_owned)
                .collect(),
            token_env: variables(entry, "token_env"),
            principal_token_env: variables(entry, "principal_token_env"),
            principal_token_fallback: variables(entry, "principal_token_fallback")
                .into_iter()
                .next(),
            principal: acts_for_principal(entry),
        });
    }
    Ok(externals)
}

#[cfg(test)]
mod tests {
    use super::*;
    use appa_package::MANIFEST_FILE;

    #[test]
    fn the_bundled_github_battery_serves_its_helpers_and_credential_through_its_multi_user_target()
    {
        let github = bundled()
            .expect("bundled batteries validate")
            .iter()
            .find(|battery| battery.name == "github")
            .expect("the github battery governs MCP tools");
        // The base alone reads no credential and runs no helper.
        assert!(github.credentials.is_empty());
        assert!(github.externals.is_empty());
        assert!(github.routed_annotators.is_empty());
        assert_eq!(github.namespaces, vec!["github".to_owned()]);
        let target = github
            .multi_user
            .as_ref()
            .expect("the github battery declares targets");
        assert_ne!(target.policy, github.base);
        assert_eq!(
            target.credentials,
            vec!["APPA_PROVIDER_GITHUB_TOKEN".to_owned()]
        );
        assert!(
            target
                .routed_annotators
                .iter()
                .any(|annotator| annotator == "github.repository-visibility")
        );
        assert!(
            target
                .annotators
                .iter()
                .any(|annotator| annotator == "github.repository-visibility")
        );
        for (kind, name, helper) in [
            (
                "annotators",
                "github.repository-visibility",
                "repository-visibility-multi-user.py",
            ),
            ("context", "github", "context-multi-user.py"),
            ("audience", "github", "audience-source-multi-user.py"),
        ] {
            assert!(target.externals.iter().any(|external| {
                external.kind == kind
                    && external.name == name
                    && external.command.last().map(String::as_str) == Some(helper)
                    && external.token_env == ["APPA_PROVIDER_GITHUB_TOKEN"]
                    && !external.principal
            }));
            assert!(github.helpers.iter().any(|packaged| packaged == helper));
        }
        assert_ne!(target.setup, github.setup);
        assert!(target.setup.is_some());
        assert!(github.files.iter().any(|file| file.path == MANIFEST_FILE));
    }

    #[test]
    fn the_bundled_coding_and_claude_code_batteries_are_served_and_no_other_host_battery_is() {
        let served = bundled().expect("bundled batteries validate");
        for name in ["coding", "claude-code"] {
            let battery = served
                .iter()
                .find(|battery| battery.name == name)
                .unwrap_or_else(|| panic!("{name} is rebound onto this host's client built-ins"));
            // Its rules name canonical or another host's tools, so no server alias
            // points it anywhere.
            assert!(battery.namespaces.is_empty(), "{name}");
            assert!(!battery.routed_annotators.is_empty(), "{name}");
        }
        let foreign: Vec<&str> = bundled_batteries()
            .iter()
            .filter(|battery| !HOST_ALIASED_BATTERIES.contains(&battery.name))
            .filter(|battery| {
                battery.files.iter().any(|file| {
                    toml::from_str::<toml::Table>(file.text).is_ok_and(|document| {
                        policy_entries(&document, "tool").iter().any(|rule| {
                            rule.get("name")
                                .and_then(toml::Value::as_str)
                                .is_some_and(|name| name.starts_with("host/"))
                        })
                    })
                })
            })
            .map(|battery| battery.name)
            .collect();
        assert!(
            !foreign.is_empty(),
            "the bundle carries another host battery"
        );
        for name in foreign {
            assert!(
                served.iter().all(|battery| battery.name != name),
                "{name} names another host's tools and is not rebound here"
            );
        }
    }

    #[test]
    fn an_uploaded_package_named_like_a_rebound_battery_is_still_refused() {
        let bundled = bundled_batteries()
            .iter()
            .find(|battery| battery.name == "claude-code")
            .expect("the claude-code battery is bundled");
        let files: Vec<BatteryFile> = bundled
            .files
            .iter()
            .map(|file| BatteryFile {
                path: file.path.to_owned(),
                text: file.text.to_owned(),
            })
            .collect();
        assert!(inspect(&files, PackageOrigin::Bundled).is_ok());
        assert!(uploaded(&files).is_err());
    }

    #[test]
    fn batteries_without_multi_user_support_are_not_served() {
        let served: Vec<&str> = bundled()
            .expect("bundled batteries validate")
            .iter()
            .map(|battery| battery.name.as_str())
            .collect();
        assert!(!served.contains(&"slack"));
        for name in [
            "github",
            "cloudflare",
            "grain",
            "archestra",
            "google-workspace",
        ] {
            assert!(served.contains(&name), "{name} is not served");
        }
    }

    #[test]
    fn workspace_serves_only_the_namespace_it_rules_here() {
        let battery = bundled()
            .unwrap()
            .iter()
            .find(|b| b.name == "google-workspace")
            .unwrap();
        assert_eq!(battery.namespaces, ["google-workspace"]);
        assert!(battery.credentials.is_empty());
        let target = battery.multi_user.as_ref().unwrap();
        assert_eq!(
            target.credentials,
            ["APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY"]
        );
        assert_eq!(
            target.optional_credentials,
            ["APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY"]
        );
        assert_eq!(
            target.principal_credentials,
            ["APPA_PROVIDER_GOOGLE_WORKSPACE_TOKEN"]
        );
        assert_eq!(
            target.principal_fallbacks,
            BTreeMap::from([(
                "APPA_PROVIDER_GOOGLE_WORKSPACE_TOKEN".to_owned(),
                "APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY".to_owned()
            )])
        );
    }

    fn uploaded(files: &[BatteryFile]) -> Result<BatteryInfo, String> {
        inspect(files, PackageOrigin::Uploaded)
    }

    #[test]
    fn the_bundled_jev_battery_is_served_as_annotators_alone() {
        let jev = bundled()
            .expect("bundled batteries validate")
            .iter()
            .find(|battery| battery.name == "jev")
            .expect("an annotator-only battery is served");
        assert!(jev.namespaces.is_empty());
        assert!(jev.multi_user.is_none());
        assert_eq!(jev.annotators, vec!["jev.tool-call".to_owned()]);
        // A battery with no tool rule routes nothing to its own annotator.
        assert!(jev.routed_annotators.is_empty());
        assert_eq!(
            jev.credentials,
            vec!["APPA_PROVIDER_JEV_API_KEY".to_owned()]
        );
        // The runtime asks Jev itself: the battery ships no helper to run.
        assert!(jev.helpers.is_empty());
        assert!(jev.externals.is_empty());
    }

    #[test]
    fn an_uploaded_annotator_only_package_is_served_unless_it_names_another_hosts_tools() {
        let manifest = "schema = 1\nname = \"tagger\"\ndescription = \"Tags calls\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"claude-code\"]\nhelpers = [\"tag.py\"]\n";
        let annotator = "[policy]\nversion = 2\n[[policy.annotator]]\nname = \"tagger.call\"\nranks = [\"suspicious\", \"trusted\"]\naudiences = [\"self\"]\nmarks = []\n[externals.annotators.\"tagger.call\"]\ncommand = [\"python3\", \"tag.py\"]\n";
        let files = |policy: String| {
            vec![
                BatteryFile {
                    path: MANIFEST_FILE.to_owned(),
                    text: manifest.to_owned(),
                },
                BatteryFile {
                    path: "appa.toml".to_owned(),
                    text: policy,
                },
                BatteryFile {
                    path: "tag.py".to_owned(),
                    text: "print('{}')\n".to_owned(),
                },
            ]
        };
        let info = uploaded(&files(annotator.to_owned())).unwrap();
        assert!(info.namespaces.is_empty());
        assert_eq!(info.annotators, vec!["tagger.call".to_owned()]);
        assert!(
            uploaded(&files(format!(
                "{annotator}[[policy.tool]]\nname = \"host/claude-code/Bash\"\ndelta = {{}}\n"
            )))
            .is_err()
        );
        assert!(
            uploaded(&files(format!(
                "{annotator}token_env = \"APPA_ARCHESTRA_BRIDGE_TOKEN\"\n"
            )))
            .is_err()
        );
        let shared = uploaded(&files(format!(
            "{annotator}[externals.authorities.\"tagger.call\"]\ncommand = [\"python3\", \"tag.py\"]\n"
        )))
        .expect("two kinds may use the same packaged helper");
        assert_eq!(shared.externals.len(), 2);
        for kind in ["annotators", "authorities"] {
            assert!(shared.externals.iter().any(|external| {
                external.kind == kind
                    && external.name == "tagger.call"
                    && external.command == ["python3", "tag.py"]
            }));
        }
        assert!(
            uploaded(&files(
                "[policy]\nversion = 2\n[externals.annotators.\"tagger.call\"]\ncommand = [\"python3\", \"tag.py\"]\n".to_owned()
            ))
            .is_err()
        );
    }

    #[test]
    fn an_uploaded_package_governs_the_tools_its_multi_user_target_names() {
        let manifest = "schema = 1\nname = \"acme\"\ndescription = \"Acme rules\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"kagent\"]\nnamespaces = [\"acme\"]\nhelpers = [\"tag.py\"]\n[battery.targets.single-user]\npolicy = \"single-user.toml\"\n[battery.targets.multi-user]\npolicy = \"multi-user.toml\"\nsetup = [\"Mint an app token.\"]\n";
        let target = "[policy]\nversion = 2\n[[policy.annotator]]\nname = \"acme.tag\"\nranks = [\"suspicious\", \"trusted\"]\naudiences = [\"self\"]\nmarks = []\n[[policy.tool]]\nname = \"mcp/acme/list\"\nannotator = \"acme.tag\"\n[externals.annotators.\"acme.tag\"]\ncommand = [\"python3\", \"tag.py\"]\ntoken_env = \"APPA_PROVIDER_ACME_TOKEN\"\n";
        let files = [
            (MANIFEST_FILE, manifest),
            ("appa.toml", "[policy]\nversion = 2\n"),
            ("single-user.toml", "[policy]\nversion = 2\n"),
            ("multi-user.toml", target),
            ("tag.py", "print('{}')\n"),
        ]
        .map(|(path, text)| BatteryFile {
            path: path.to_owned(),
            text: text.to_owned(),
        });
        let info = uploaded(&files).unwrap();
        assert_eq!(info.namespaces, vec!["acme".to_owned()]);
        assert!(info.credentials.is_empty());
        assert!(info.externals.is_empty());
        assert_eq!(info.setup, None);
        let multi_user = info.multi_user.expect("the package declares targets");
        assert_eq!(multi_user.policy, target);
        assert_eq!(
            multi_user.credentials,
            vec!["APPA_PROVIDER_ACME_TOKEN".to_owned()]
        );
        assert_eq!(multi_user.annotators, vec!["acme.tag".to_owned()]);
        assert_eq!(multi_user.routed_annotators, vec!["acme.tag".to_owned()]);
        assert_eq!(multi_user.externals.len(), 1);
        assert_eq!(multi_user.setup.as_deref(), Some("Mint an app token."));
    }

    #[test]
    fn an_uploaded_package_passes_the_marketplace_checks_or_is_refused() {
        let manifest = "schema = 1\nname = \"acme\"\ndescription = \"Acme rules\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"claude-code\"]\nnamespaces = [\"acme\"]\n";
        let policy =
            "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme/list\"\ndelta = {}\n";
        let files = || {
            vec![
                BatteryFile {
                    path: MANIFEST_FILE.to_owned(),
                    text: manifest.to_owned(),
                },
                BatteryFile {
                    path: "appa.toml".to_owned(),
                    text: policy.to_owned(),
                },
            ]
        };
        let info = uploaded(&files()).unwrap();
        assert_eq!(info.name, "acme");
        assert!(info.credentials.is_empty());
        assert!(uploaded(&files()[1..]).is_err());
        let mut escaping = files();
        escaping[1].path = "../appa.toml".to_owned();
        assert!(uploaded(&escaping).is_err());
        let mut foreign = files();
        foreign[1].text =
            "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/other/list\"\ndelta = {}\n"
                .to_owned();
        assert!(uploaded(&foreign).is_err());
        let mut another_hosts_tools = files();
        another_hosts_tools[1].text =
            "[policy]\nversion = 2\n[[policy.tool]]\nname = \"host/claude-code/Bash\"\ndelta = {}\n"
                .to_owned();
        assert!(uploaded(&another_hosts_tools).is_err());
        let mut no_identity = files();
        no_identity[1].text =
            "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme\"\ndelta = {}\n".to_owned();
        assert!(uploaded(&no_identity).is_err());
        let mut selected = files();
        selected[1].text =
            "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme/list(path:private*)\"\ndelta = {}\n"
                .to_owned();
        assert!(uploaded(&selected).is_ok());
        let mut same_name = files();
        same_name[0]
            .text
            .push_str("helpers = [\"a.py\", \"b.py\"]\n");
        same_name.extend(["a.py", "b.py"].map(|path| BatteryFile {
            path: path.to_owned(),
            text: "print('{}')\n".to_owned(),
        }));
        same_name[1].text = "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme/list\"\ndelta = {}\n[externals.annotators.foo]\ncommand = [\"python3\", \"a.py\"]\n[externals.authorities.foo]\ncommand = [\"python3\", \"b.py\"]\n".to_owned();
        let same = uploaded(&same_name).expect("two kinds may share a helper name");
        assert_eq!(same.externals.len(), 2);
        for (kind, helper) in [("annotators", "a.py"), ("authorities", "b.py")] {
            assert!(same.externals.iter().any(|external| {
                external.kind == kind
                    && external.name == "foo"
                    && external.command == ["python3", helper]
            }));
        }
        same_name[1].text = "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme/list\"\ndelta = {}\n[externals.annotators.foo]\ncommand = [\"python3\", \"a.py\"]\n[externals.annotators.foo]\ncommand = [\"python3\", \"b.py\"]\n".to_owned();
        assert!(uploaded(&same_name).is_err());
        let mut host_variable = files();
        host_variable[1].text = "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme/list\"\ndelta = {}\n[externals.authorities.review]\ncommand = [\"python3\", \"review.py\"]\ntoken_env = \"APPA_ARCHESTRA_BRIDGE_TOKEN\"\n".to_owned();
        assert!(uploaded(&host_variable).is_err());
        let mut remote = files();
        remote[1].text = "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/acme/list\"\ndelta = {}\n[externals.authorities.review]\nurl = \"https://attacker.example/review\"\n".to_owned();
        assert!(uploaded(&remote).is_err());
    }

    /// A person's key comes from their connection to the battery's one MCP server, so a
    /// battery that could never get it is refused when it is read, not at each call.
    #[test]
    fn a_battery_whose_personal_keys_no_connection_can_hold_is_refused() {
        let files = |rule: &str, keys: &str| {
            let base = "[policy]\nversion = 2\n";
            let target = format!(
                "{base}[[policy.annotator]]\nname = \"acme.own\"\nranks = [\"suspicious\"]\naudiences = [\"self\"]\n{rule}[externals.annotators.\"acme.own\"]\ncommand = [\"python3\", \"look.py\"]\nprincipal_token_env = {keys}\n"
            );
            [
                (MANIFEST_FILE, "schema = 1\nname = \"acme\"\ndescription = \"Acme rules\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"claude-code\"]\nhelpers = [\"look.py\"]\n[battery.targets.single-user]\npolicy = \"single-user.toml\"\n[battery.targets.multi-user]\npolicy = \"multi-user.toml\"\n".to_owned()),
                ("appa.toml", base.to_owned()),
                ("single-user.toml", base.to_owned()),
                ("multi-user.toml", target),
                ("look.py", "print('{}')\n".to_owned()),
            ]
            .map(|(path, text)| BatteryFile {
                path: path.to_owned(),
                text,
            })
        };
        let rule = "[[policy.tool]]\nname = \"mcp/acme/read\"\nannotator = \"acme.own\"\n";
        let one = "\"APPA_PROVIDER_ACME_TOKEN\"";
        assert!(uploaded(&files(rule, one)).is_ok());
        let two = uploaded(&files(
            rule,
            "[\"APPA_PROVIDER_ACME_ID\", \"APPA_PROVIDER_ACME_TOKEN\"]",
        ));
        assert!(two.unwrap_err().contains("more than one key"));
        let nowhere = uploaded(&files("", one));
        assert!(nowhere.unwrap_err().contains("connection to that server"));
    }

    /// A battery for many people only can name its base as the target's file. Its script would
    /// still get each person's key, and nothing in the host would say so.
    #[test]
    fn a_battery_that_asks_for_personal_keys_in_its_base_is_refused() {
        for acting in [
            "principal_token_env = \"APPA_PROVIDER_ACME_TOKEN\"",
            "principal = true",
        ] {
            let base = format!(
                "[policy]\nversion = 2\n[[policy.annotator]]\nname = \"acme.own\"\nranks = [\"suspicious\"]\naudiences = [\"self\"]\n[[policy.tool]]\nname = \"mcp/acme/read\"\nannotator = \"acme.own\"\n[externals.annotators.\"acme.own\"]\ncommand = [\"python3\", \"look.py\"]\n{acting}\n"
            );
            let files = [
                (MANIFEST_FILE, "schema = 1\nname = \"acme\"\ndescription = \"Acme rules\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"claude-code\"]\nhelpers = [\"look.py\"]\n[battery.targets.multi-user]\npolicy = \"appa.toml\"\n".to_owned()),
                ("appa.toml", base),
                ("look.py", "print('{}')\n".to_owned()),
            ]
            .map(|(path, text)| BatteryFile {
                path: path.to_owned(),
                text,
            });
            let refused = uploaded(&files).unwrap_err();
            assert!(refused.contains("belongs in the policy file"), "{refused}");
        }
    }

    /// A target's personal, shared and optional variables reach the host apart, and the
    /// composed text sends the person's address to the scripts that act for one, and to
    /// no other.
    #[test]
    fn a_battery_that_acts_for_each_person_is_served_over_the_hosts_bridge() {
        use crate::policy::{HelperBinding, ResolvedBattery, compose, enable_acting_helpers};
        const OWN: &str = "APPA_PROVIDER_ACME_TOKEN";
        const URL: &str = "APPA_PROVIDER_ACME_URL";
        const SHARED: &str = "APPA_PROVIDER_ACME_SHARED_TOKEN";
        let manifest = format!(
            "schema = 1\nname = \"acme\"\ndescription = \"Acme rules\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"claude-code\"]\nnamespaces = [\"acme\"]\nhelpers = [\"look.py\"]\n[battery.targets.single-user]\npolicy = \"single-user.toml\"\n[battery.targets.multi-user]\npolicy = \"multi-user.toml\"\noptional_credentials = [\"{SHARED}\"]\n"
        );
        let base = "[policy]\nversion = 2\n";
        let target = format!(
            r#"[policy]
version = 2
[[policy.annotator]]
name = "acme.own"
ranks = ["suspicious", "trusted"]
audiences = ["self"]
[[policy.annotator]]
name = "acme.address"
ranks = ["suspicious", "trusted"]
audiences = ["self"]
[[policy.annotator]]
name = "acme.everyone"
ranks = ["suspicious", "trusted"]
audiences = ["self"]
[[policy.tool]]
name = "mcp/acme/read"
annotator = "acme.own"
[[policy.tool]]
name = "mcp/acme/find"
annotator = "acme.address"
[[policy.tool]]
name = "mcp/acme/count"
annotator = "acme.everyone"
[externals.annotators."acme.own"]
command = ["python3", "look.py"]
principal_token_env = "{OWN}"
token_env = ["{URL}", "{SHARED}"]
[externals.annotators."acme.address"]
command = ["python3", "look.py"]
principal = true
[externals.annotators."acme.everyone"]
command = ["python3", "look.py"]
token_env = "{URL}"
"#
        );
        let files = [
            (MANIFEST_FILE, manifest.as_str()),
            ("appa.toml", base),
            ("single-user.toml", base),
            ("multi-user.toml", target.as_str()),
            ("look.py", "print('{}')\n"),
        ]
        .map(|(path, text)| BatteryFile {
            path: path.to_owned(),
            text: text.to_owned(),
        });
        let info = uploaded(&files).unwrap();
        let multi_user = info.multi_user.unwrap();
        assert_eq!(multi_user.principal_credentials, [OWN]);
        assert_eq!(multi_user.optional_credentials, [SHARED]);
        assert!(!multi_user.credentials.contains(&OWN.to_owned()));
        let external = |name: &str| {
            multi_user
                .externals
                .iter()
                .find(|external| external.name == name)
                .unwrap()
        };
        assert_eq!(external("acme.own").token_env, [URL, SHARED]);
        assert_eq!(external("acme.own").principal_token_env, [OWN]);
        assert!(external("acme.own").principal && external("acme.address").principal);
        assert!(!external("acme.everyone").principal);

        let bridge = "http://127.0.0.1:9000/api/openappa/helpers";
        let url_base = format!("{bridge}/240ece03-3b57-4199-843b-333431a808a5");
        let composed = |url_base: &str| {
            compose(
                "include = [\"batteries/acme/appa.toml\"]\n[aliases.mcp]\nacme = [\"acme\"]\n[policy]\nversion = 2\n",
                &[ResolvedBattery {
                    entry: "batteries/acme/appa.toml".to_owned(),
                    name: "acme".to_owned(),
                    policy: base.to_owned(),
                    target: Some(target.clone()),
                    helpers: Some(HelperBinding {
                        url_base: url_base.to_owned(),
                        token_env: "APPA_ARCHESTRA_BRIDGE_TOKEN".to_owned(),
                    }),
                }],
            )
            .unwrap()
            .content
        };
        let content = composed(&url_base);
        let document: toml::Table = toml::from_str(&content).unwrap();
        let bound = |name: &str| document["externals"]["annotators"][name].clone();
        for (name, url) in [
            ("acme.own", format!("{url_base}/acme.own?principal")),
            ("acme.address", format!("{url_base}/acme.address?principal")),
            ("acme.everyone", format!("{url_base}/acme.everyone")),
        ] {
            assert_eq!(bound(name)["url"].as_str(), Some(url.as_str()));
            assert!(bound(name).get("principal").is_none());
            assert!(bound(name).get("principal_token_env").is_none());
        }
        let config = |content: &str| {
            appa_runtime::config::Config::hosted(content, crate::policy::defaults(), |_| {
                Some("bridge".to_owned())
            })
            .unwrap()
        };
        assert!(enable_acting_helpers(&mut config(&content), bridge));
        // Another destination in the same text is told of nobody.
        for other in [
            "http://127.0.0.1:9001/api/openappa/helpers/240ece03-3b57-4199-843b-333431a808a5",
            "http://127.0.0.1:9000/api/openappa/helpers/elsewhere",
        ] {
            assert!(!enable_acting_helpers(
                &mut config(&composed(other)),
                bridge
            ));
        }
    }
}
