//! The batteries an organization keeps in the `batteries/` folder of its policy
//! repository, checked together as `appa battery check` checks them.
use crate::batteries::{BatteryFile, BatteryInfo, PackageOrigin, inspect, validated};
use appa_package::reach::reaches_beyond;
use appa_package::{Battery, Package, Role, bundled_batteries, check_ownership};
use std::sync::OnceLock;

/// The policy file an organization's `batteries/*/appa.toml` include names.
const POLICY_FILE: &str = "appa.toml";

/// One folder of `batteries/`, by its name.
pub(crate) struct BatteryFolder {
    pub name: String,
    pub files: Vec<BatteryFile>,
}

/// Each folder's battery, or why the policy cannot include it, in the order given.
pub(crate) fn inspect_folders(
    folders: &[BatteryFolder],
) -> Result<Vec<Result<BatteryInfo, String>>, String> {
    let shipped = shipped()?;
    let mut accepted: Vec<Package> = Vec::new();
    Ok(folders
        .iter()
        .map(|folder| {
            let (package, info) = inspect_folder(folder)?;
            for other in shipped {
                check_ownership(&[other.clone(), package.clone()]).map_err(|error| {
                    format!(
                        "{error}. OpenAPPA ships {name}: include batteries/{name}/{POLICY_FILE}, and write what you change about its server in the policy itself",
                        name = other.name
                    )
                })?;
            }
            for other in &accepted {
                check_ownership(&[other.clone(), package.clone()])
                    .map_err(|error| error.to_string())?;
            }
            accepted.push(package);
            Ok(info)
        })
        .collect())
}

fn inspect_folder(folder: &BatteryFolder) -> Result<(Package, BatteryInfo), String> {
    let package = validated(&folder.files)?;
    let info = inspect(&folder.files, PackageOrigin::Uploaded)?;
    if folder.name != package.name.as_str() {
        return Err(format!(
            "the battery is named {name}, so its folder must be batteries/{name}",
            name = package.name
        ));
    }
    // `inspect` refuses a plugin.
    let Role::Battery(battery) = &package.role else {
        return Err(format!("{} is not a battery", package.name));
    };
    if battery.base.as_str() != POLICY_FILE {
        return Err(format!(
            "its policy must be {POLICY_FILE}, not {}",
            battery.base
        ));
    }
    let beyond = reaches_beyond(&documents(&folder.files, battery));
    if !beyond.is_empty() {
        return Err(beyond.join("; "));
    }
    Ok((package, info))
}

/// Every policy file the battery can deploy. `inspect` parsed each of them.
fn documents(files: &[BatteryFile], battery: &Battery) -> Vec<toml::Table> {
    let targets = battery.targets.policies().into_iter().flat_map(|targets| {
        targets
            .iter()
            .map(|(_, policy)| policy.policy.as_str())
            .collect::<Vec<_>>()
    });
    std::iter::once(battery.base.as_str())
        .chain(targets)
        .filter_map(|path| files.iter().find(|file| file.path == path))
        .filter_map(|file| toml::from_str(&file.text).ok())
        .collect()
}

/// Every battery OpenAPPA ships, whether or not this host serves it.
fn shipped() -> Result<&'static [Package], String> {
    static SHIPPED: OnceLock<Result<Vec<Package>, String>> = OnceLock::new();
    SHIPPED
        .get_or_init(|| {
            bundled_batteries()
                .iter()
                .map(|battery| {
                    let files: Vec<BatteryFile> = battery
                        .files
                        .iter()
                        .map(|file| BatteryFile {
                            path: file.path.to_owned(),
                            text: file.text.to_owned(),
                        })
                        .collect();
                    validated(&files)
                        .map_err(|error| format!("shipped battery {}: {error}", battery.name))
                })
                .collect()
        })
        .as_deref()
        .map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A battery folder for one server, with `extra` appended to its policy.
    fn folder(name: &str, extra: &str) -> BatteryFolder {
        let manifest = format!(
            "schema = 1\nname = \"{name}\"\ndescription = \"Rules for {name}\"\n[battery]\npolicy = \"appa.toml\"\nhosts = [\"claude-code\"]\n"
        );
        let policy = format!(
            "[policy]\nversion = 2\n[[policy.tool]]\nname = \"mcp/{name}/read\"\ndelta = {{}}\n{extra}"
        );
        BatteryFolder {
            name: name.to_owned(),
            files: [("appa-package.toml", manifest), ("appa.toml", policy)]
                .map(|(path, text)| BatteryFile {
                    path: path.to_owned(),
                    text,
                })
                .into(),
        }
    }

    fn refusal(folders: &[BatteryFolder]) -> String {
        inspect_folders(folders)
            .unwrap()
            .into_iter()
            .find_map(Result::err)
            .expect("a folder is refused")
    }

    #[test]
    fn folders_of_different_servers_are_accepted_together() {
        let checked = inspect_folders(&[folder("shop", ""), folder("desk", "")]).unwrap();
        let names: Vec<String> = checked
            .into_iter()
            .map(|battery| battery.unwrap().name)
            .collect();
        assert_eq!(names, ["shop", "desk"]);
    }

    #[test]
    fn a_folder_carries_its_batterys_own_name_and_no_shipped_one() {
        let renamed = BatteryFolder {
            name: "store".into(),
            ..folder("shop", "")
        };
        assert_eq!(
            refusal(&[renamed]),
            "the battery is named shop, so its folder must be batteries/shop"
        );
        assert!(refusal(&[folder("github", "")]).contains("OpenAPPA ships github"));
    }

    #[test]
    fn two_folders_cannot_rule_one_server() {
        let mut second = folder("shop-extra", "");
        for file in &mut second.files {
            file.text = file
                .text
                .replace("mcp/shop-extra/read", "mcp/shop/write")
                .replace(
                    "hosts = [\"claude-code\"]\n",
                    "hosts = [\"claude-code\"]\nnamespaces = [\"shop\"]\n",
                );
        }
        assert!(refusal(&[folder("shop", ""), second]).contains("shop"));
    }

    #[test]
    fn a_folder_that_could_approve_another_servers_calls_is_refused() {
        let untagged = "[[policy.authority]]\nname = \"shop.anyone\"\nbuiltin = \"hitl\"\n[policy.authority.permits]\ntrust_at_least = \"suspicious\"\n";
        assert!(refusal(&[folder("shop", untagged)]).contains("has no tags"));
    }

    #[test]
    fn a_refusal_names_the_file_inside_the_folder() {
        let error = refusal(&[folder("shop", "[policy.unknown]\nfield = 1\n")]);
        assert!(error.starts_with("appa.toml "), "{error}");
    }

    #[test]
    fn one_refused_folder_leaves_the_others_readable() {
        let checked = inspect_folders(&[folder("github", ""), folder("shop", "")]).unwrap();
        assert!(checked[0].is_err());
        assert!(checked[1].is_ok());
    }
}
