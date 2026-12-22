//! The `claudeDesktopProfile` step: makes the setup's profile the one
//! Claude Desktop applies.
//!
//! `configLibrary/_meta.json` lists the profiles (`entries`: an id and a
//! name each) and names the applied one (`appliedId`). The step lists the
//! setup's profile and applies it. Its undo takes the profile off the list
//! and applies again the profile that was applied before the first setup,
//! when the list still has it.
//!
//! The profile itself is the file `configLibrary/<id>.json`, which the
//! plan's other steps fill key by key. Archestra's installer used the same
//! id: a setup it made is taken over, key by key, as other earlier setups
//! are. What of it holds Claude Desktop in its third-party mode is taken
//! over by any connect, also one whose plan has no LLM proxy
//! ([`of_installer`]).

use serde_json::{Value, json};

use super::{LIBRARY, desktop_dir};
use crate::connect::edit::{self, JsonChange, StepError};
use crate::connect::files::{self, bytes_hash};
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::{Document, value_hash};
use crate::connect::legacy::origin_of;
use crate::connect::paths::{Base, Environment};
use crate::connect::plan::{Action, DesktopCredential, DesktopProfile, Part, Plan, Step};
use crate::connect::receipt::Receipt;
use crate::connect::steps::{Record, StepCx, journal_change};
use crate::connect::undo::{
    DesktopProfileEntry, FilePrior, FileUndo, JsonKey, Prior, Undo, UndoCx, UndoEntry, Undone,
    lock_for,
};

const ENTRIES: &str = "entries";
const APPLIED: &str = "appliedId";

/// The id of the setup's profile, the same on every computer: the one a
/// plan names, and the one Archestra's installer for Claude Desktop used
/// (`CLAUDE_DESKTOP_PROFILE_ID` of the deployment).
pub(crate) const PROFILE_ID: &str = "aa157426-f6a9-5ac5-8471-3b30b42bbe8f";

/// Claude Desktop's own settings in its third-party folder, and the key
/// that turns the third-party mode on.
const APP_CONFIG: &str = "claude_desktop_config.json";
const MODE: &str = "deploymentMode";
const THIRD_PARTY: &str = "3p";

/// The ids of the plan's steps that write the same places.
const PROFILE_STEP: &str = "claude-desktop.profile";
const MODE_STEP: &str = "claude-desktop.proxy.mode";
/// The id of an entry that no step of a plan has.
const EARLIER_STEP: &str = "claude-desktop.earlier";

/// The keys of the profile where Archestra's installer wrote a credential
/// in the clear: the one of the LLM proxy, a key of Archestra among the
/// headers, and the token in the address of the marketplace. Each with the
/// id and the part of the plan's step for the same place.
const KEYS_OF_THE_INSTALLER: [(&str, &str, Part); 3] = [
    (
        DesktopCredential::API_KEY,
        "claude-desktop.proxy.stale-key",
        Part::Proxy,
    ),
    (
        "inferenceCustomHeaders",
        "claude-desktop.proxy.headers",
        Part::Proxy,
    ),
    (MARKETPLACES, "claude-desktop.marketplace", Part::Skills),
];
const MARKETPLACES: &str = "allowedPluginMarketplaces";

/// How the name of the installer's copy of a file ends, as the file was
/// before the installer ran. A second run of an installer copied the profile of
/// the first one so, with its credentials.
const BACKUP: &str = ".before-archestra";

/// `file` is the setup's own profile. Archestra made that file, by the
/// installer or by this program, and nothing in it is the person's: a
/// value that a step finds in its place is an earlier setup's, which a
/// disconnect removes and no receipt keeps (it can hold a key).
pub(crate) fn is_the_setups(cx: &StepCx<'_>, file: &std::path::Path) -> bool {
    cx.app.client_id == super::CLIENT_ID
        && desktop_dir(cx.paths)
            .is_ok_and(|dir| file == dir.join(LIBRARY).join(format!("{PROFILE_ID}.json")))
}

/// As [`is_the_setups`], for an undo: by the place of the file in the
/// folder of Claude Desktop that the entry names.
pub(crate) fn is_the_setups_file(client_id: &str, file: &std::path::Path) -> bool {
    client_id == super::CLIENT_ID
        && file.ends_with(std::path::Path::new(LIBRARY).join(format!("{PROFILE_ID}.json")))
}

/// The managed MCP servers of a profile.
const SERVERS: &str = "managedMcpServers";

/// The addresses in a list of servers or marketplaces.
fn urls_in(list: &Value) -> Vec<String> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("url").and_then(Value::as_str))
        .map(str::to_owned)
        .collect()
}

/// The addresses of a profile that the installer named profiles by.
fn addresses(profile: &Document) -> Vec<String> {
    let listed = |name: &str| profile.get(&key(name)).map(urls_in).unwrap_or_default();
    profile
        .get(&key(DesktopCredential::BASE_URL))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .into_iter()
        .chain(listed(SERVERS))
        .chain(listed(MARKETPLACES))
        .collect()
}

/// `id` is one that the first installers gave their profile: made from an
/// address in the profile itself (the LLM proxy, the gateway, the
/// marketplace). The installer of now takes such a profile for its own
/// too, and so does a connect.
fn is_an_id_of_before(id: &str, profile: &Document) -> bool {
    addresses(profile)
        .iter()
        .any(|address| super::uuid5_of_url(&format!("archestra-desktop:{address}")) == id)
}

/// The plan sets Claude Desktop up in the place of an installer's
/// third-party setup: with a profile of its own (the LLM proxy), or with a
/// local server that Desktop reads only out of the third-party mode. A
/// plan with neither only says what its parts need (a sign-in of the
/// program): it puts nothing in the place of a setup that works.
fn has_a_setup_for(plan: &Plan) -> bool {
    plan.steps.iter().any(|step| {
        matches!(
            step.action,
            Action::ClaudeDesktopProfile(_) | Action::ClaudeDesktopLocalGateway(_)
        )
    })
}

/// Whether `current`, in the place where `step` writes, is an earlier
/// setup's: anything in the setup's own profile ([`is_the_setups`]), and
/// elsewhere what names the setup ([`crate::connect::earlier`]). `same`:
/// it is what the step writes.
pub(crate) fn of_an_earlier_setup(
    cx: &StepCx<'_>,
    step: &Step,
    file: &std::path::Path,
    current: &Value,
    same: bool,
) -> bool {
    is_the_setups(cx, file) || cx.earlier.owns(step.part, current, same)
}

fn read(file: &std::path::Path) -> Option<Document> {
    std::fs::read(file)
        .ok()
        .and_then(|bytes| Document::parse(&bytes).ok())
}

/// The applied profile, when it is Archestra's: the setup's own, or one
/// under an id of before. An id is a name of a file here: only a UUID is
/// read.
fn applied_of_archestra(library: &std::path::Path) -> Option<String> {
    read(&library.join("_meta.json"))
        .and_then(|document| {
            document
                .get(&key(APPLIED))
                .and_then(Value::as_str)
                .filter(|id| super::is_uuid(id) && is_applied(&document, id))
                .map(str::to_owned)
        })
        .filter(|id| {
            id == PROFILE_ID
                || read(&library.join(format!("{id}.json")))
                    .is_some_and(|profile| is_an_id_of_before(id, &profile))
        })
}

/// Claude Desktop is in its third-party mode with a profile that is not
/// of the setup: the mode is on, and the applied profile is none that
/// `going` (the entries of the setup of before, which the run takes out)
/// has. It is the person's own, or what an installer put over the setup
/// later. A connect leaves that mode as it is, and Desktop then reads its
/// third-party folder, not the local servers of its own file.
pub(crate) fn third_party_with_another_profile(env: &Environment, going: &[UndoEntry]) -> bool {
    let dir = env.resolve(Base::ClaudeDesktopDir);
    let on = read(&dir.join(APP_CONFIG)).is_some_and(|document| {
        document.get(&key(MODE)).and_then(Value::as_str) == Some(THIRD_PARTY)
    });
    let applied = read(&dir.join(LIBRARY).join("_meta.json")).and_then(|document| {
        document
            .get(&key(APPLIED))
            .and_then(Value::as_str)
            .map(str::to_owned)
    });
    on && !going.iter().any(|entry| match &entry.undo {
        Undo::ClaudeDesktopProfile(profile) => applied.as_deref() == Some(profile.id.as_str()),
        _ => false,
    })
}

/// `entries` (those of a receipt) set Claude Desktop up: its profile, or
/// the local server in its own file.
fn is_set_up_by(entries: &[UndoEntry]) -> bool {
    entries.iter().any(|entry| match &entry.undo {
        Undo::ClaudeDesktopProfile(_) => true,
        Undo::JsonKey(key) => key.at.first().is_some_and(|name| name == "mcpServers"),
        _ => false,
    })
}

/// The entry of a receipt for the setup's profile in the list.
fn profile_of(receipt: &Receipt) -> Option<&DesktopProfileEntry> {
    receipt.undo.iter().find_map(|entry| match &entry.undo {
        Undo::ClaudeDesktopProfile(profile) => Some(profile),
        _ => None,
    })
}

/// The origins of the plan's own places: its deployment, its LLM proxy, its
/// gateway and its marketplace, on or off. An address in a text (the
/// instructions of an organization) is not one.
pub(crate) fn origins_of(plan: &Plan) -> Vec<String> {
    let mut origins: Vec<String> = plan
        .all_steps()
        .iter()
        .flat_map(|step| match &step.action {
            Action::ClaudeDesktopCredential(step) => vec![step.url.clone()],
            Action::ClaudeDesktopGateway(step) => vec![step.url.clone()],
            Action::ClaudeDesktopLocalGateway(step) => vec![step.url.clone()],
            Action::ClaudeDesktopMarketplace(step) => vec![step.clone_url.clone()],
            // The gateway of a setup without the sign-in of the program.
            Action::JsonSet(step) if step.at == key(SERVERS) => urls_in(&step.value),
            _ => Vec::new(),
        })
        .chain([plan.base_url.clone()])
        .filter_map(|address| origin_of(&address))
        .collect();
    origins.sort();
    origins.dedup();
    origins
}

/// A profile names the deployment of `receipt`: by the addresses of the
/// receipt, or those of `plan` (a deployment can have moved since an
/// installer ran, and its LLM proxy can have a host of its own).
fn names_the_deployment(receipt: &Receipt, plan: Option<&Plan>) -> impl Fn(&Document) -> bool {
    let mut origins = receipt.origins.clone();
    origins.extend(origin_of(&receipt.base_url));
    if let Some(plan) = plan {
        origins.extend(origins_of(plan));
    }
    move |profile| {
        addresses(profile)
            .iter()
            .any(|address| origin_of(address).is_some_and(|origin| origins.contains(&origin)))
    }
}

/// What an installer left ([`of_installer`]) that a connect of `plan`
/// takes over beside `receipt`.
///
/// With no setup of Desktop in a receipt, that is all of it. Beside a
/// setup, it is:
///
/// - What is in the setup's own file. Every installer of now writes the
///   same one ([`PROFILE_ID`]), so where the receipt wrote it, or the plan
///   does, it goes with the setup.
/// - What an installer of the same deployment applied.
/// - All of it, when the connect moves Desktop to another deployment.
///
/// What stays is the applied profile of another deployment: the person ran
/// that installer after the setup, by choice, and a refresh of the setup
/// does not take it out. A plan that sets nothing up in its place leaves an
/// installer's setup too.
pub(crate) fn in_the_way(
    env: &Environment,
    plan: &Plan,
    receipt: Option<&Receipt>,
) -> Vec<UndoEntry> {
    let dir = env.resolve(Base::ClaudeDesktopDir);
    let set_up = receipt.filter(|receipt| is_set_up_by(&receipt.undo));
    if !has_a_setup_for(plan) {
        return set_up
            .map(|receipt| over_the_setup(receipt, Some(plan)))
            .unwrap_or_default();
    }
    let Some(receipt) = set_up else {
        return of_installer(&dir, None, &|_| true);
    };
    let library = dir.join(LIBRARY);
    let had = profile_of(receipt);
    let ours = names_the_deployment(receipt, Some(plan));
    let id = applied_of_archestra(&library).unwrap_or_else(|| PROFILE_ID.to_owned());
    let the_setups_own = id == PROFILE_ID
        && (had.is_some()
            || plan
                .steps
                .iter()
                .any(|step| matches!(step.action, Action::ClaudeDesktopProfile(_))));
    let moves = receipt.base_url.trim_end_matches('/') != plan.base_url.trim_end_matches('/')
        && (receipt.deployment_id.is_none() || receipt.deployment_id != plan.deployment_id);
    if moves
        || the_setups_own
        || read(&library.join(format!("{id}.json"))).is_some_and(|profile| ours(&profile))
    {
        of_installer(&dir, had, &|profile| moves || ours(profile))
    } else if had.is_some() {
        credentials(&library, &ours)
    } else {
        Vec::new()
    }
}

/// What an installer wrote over the profile of the setup of `receipt`, and
/// no entry of the receipt has: the credentials in the setup's own file,
/// and a profile of the same deployment under an id of before that it
/// applied. It goes when the setup's profile goes. The places are those of
/// the receipt: the environment can name another folder since.
///
/// A setup without a profile of its own takes nothing of an installer with
/// it: what is there is the installer's own setup ([`what_stays`]).
pub(crate) fn over_the_setup(receipt: &Receipt, plan: Option<&Plan>) -> Vec<UndoEntry> {
    let Some((had, library)) = profile_of(receipt).and_then(|had| Some((had, had.meta.parent()?)))
    else {
        return Vec::new();
    };
    let ours = names_the_deployment(receipt, plan);
    let mut entries = applied_of_archestra(library)
        .filter(|id| {
            id != PROFILE_ID
                && read(&library.join(format!("{id}.json"))).is_some_and(|profile| ours(&profile))
        })
        .map_or_else(Vec::new, |id| {
            applied_profile(library, &id, had.previous_applied.as_deref())
        });
    entries.extend(credentials(library, &ours));
    entries.retain(|entry| {
        let target = entry.target();
        receipt.undo.iter().all(|other| other.target() != target)
    });
    entries
}

/// What to tell the person about a setup that an installer made and that is
/// still there once the setup of `receipt` is gone: the applied profile,
/// when it is Archestra's, and what has a credential of an installer in it.
/// Each file with its deployment: it can be one that the person still uses.
pub(crate) fn what_stays(env: &Environment, receipt: &Receipt) -> Option<String> {
    let library = profile_of(receipt)
        .and_then(|had| had.meta.parent().map(std::path::Path::to_path_buf))
        .unwrap_or_else(|| {
            receipt
                .paths
                .get(Base::ClaudeDesktopDir)
                .map_or_else(|| env.resolve(Base::ClaudeDesktopDir), Into::into)
                .join(LIBRARY)
        });
    let applied = applied_of_archestra(&library);
    let mut files: Vec<std::path::PathBuf> = applied
        .iter()
        .map(|id| library.join(format!("{id}.json")))
        .chain(
            credentials(&library, &|_| true)
                .iter()
                .flat_map(UndoEntry::files),
        )
        .collect();
    files.sort();
    files.dedup();
    if files.is_empty() {
        return None;
    }
    let files: Vec<String> = files
        .iter()
        .map(|file| {
            let mut of: Vec<String> = read(file)
                .map(|profile| addresses(&profile))
                .unwrap_or_default()
                .iter()
                .filter_map(|address| origin_of(address))
                .collect();
            of.sort();
            of.dedup();
            let of = if of.is_empty() {
                "names no deployment".to_owned()
            } else {
                format!("for {}", of.join(" and "))
            };
            format!("{} ({of})", file.display())
        })
        .collect();
    let meta = library.join("_meta.json");
    let meta = meta.display();
    // The third-party mode needs a profile: it goes with the installer's.
    // The person can have had one of their own before. The installer's
    // copies do not say what they want now, so that is theirs to choose.
    let config = library.parent().map(|dir| dir.join(APP_CONFIG));
    let mode = config
        .as_ref()
        .filter(|config| {
            applied.is_some()
                && read(config).is_some_and(|document| {
                    document.get(&key(MODE)).and_then(Value::as_str) == Some(THIRD_PARTY)
                })
        })
        .map(|config| format!(", and take {MODE} out of {}", config.display()))
        .unwrap_or_default();
    let own = config
        .filter(|_| applied.is_some())
        .zip(own_before(&library))
        .map(|(config, (id, name))| {
            format!(
                " Before an installer ran, your profile \"{name}\" was the selected one in Claude Desktop's list of third-party profiles. If you want Claude Desktop to use it, set {APPLIED} to {id} instead, and {MODE} to {THIRD_PARTY} in {}.",
                config.display()
            )
        })
        .unwrap_or_default();
    Some(format!(
        "An installer of Archestra set Claude Desktop up too, and archestra leaves that as it is: {}. If you do not use it any more, quit Claude Desktop, delete what is listed here, take their ids out of {meta} (its entries and its {APPLIED}){mode}.{own}",
        files.join(", "),
    ))
}

/// The profile of the person's own (its id and name) that was the selected
/// one before an installer ran, by the installer's copy of the list. Only
/// one that is still there. Desktop used it only if it was in its
/// third-party mode, which the copies do not tell for sure.
fn own_before(library: &std::path::Path) -> Option<(String, String)> {
    let before = read(&library.join(format!("_meta.json{BACKUP}")))?;
    let id = before.get(&key(APPLIED))?.as_str()?;
    let profile = read(&library.join(format!("{id}.json"))).filter(|_| super::is_uuid(id))?;
    if id == PROFILE_ID || is_an_id_of_before(id, &profile) {
        return None;
    }
    let list = read(&library.join("_meta.json"))?;
    let listed = list
        .get(&key(ENTRIES))?
        .as_array()?
        .iter()
        .find(|entry| id_of(entry) == Some(id))?;
    let name = listed.get("name").and_then(Value::as_str).unwrap_or(id);
    Some((id.to_owned(), name.to_owned()))
}

/// What to tell the person when a run took the setup's profile out (one of
/// `before`, the entries of the setup until then), no profile is applied
/// now, and they had one of their own before an installer ran. Nothing
/// applies it again by itself: the installer's copy is of its first run,
/// and does not say what they used last.
pub(crate) fn none_applied_now(before: &[UndoEntry]) -> Option<String> {
    let meta = before.iter().find_map(|entry| match &entry.undo {
        Undo::ClaudeDesktopProfile(profile) => Some(&profile.meta),
        _ => None,
    })?;
    if read(meta)?.get(&key(APPLIED)).is_some() {
        return None;
    }
    let (_, name) = own_before(meta.parent()?)?;
    Some(format!(
        "Before an installer of Archestra ran, the profile \"{name}\" was the selected one in Claude Desktop's list of third-party profiles. It is still in that list, but no profile is selected now, and archestra does not select it by itself: choose it in Claude Desktop if you want to use it."
    ))
}

fn entry(step: &str, undo: Undo) -> UndoEntry {
    UndoEntry {
        step_id: step.to_owned(),
        part: Some(Part::Proxy),
        undo,
    }
}

/// A key that the installer set where the person had none.
fn set(file: std::path::PathBuf, name: &str, value: &Value) -> Undo {
    Undo::JsonKey(JsonKey {
        file,
        at: key(name),
        replaced: Prior::of(None),
        wrote: value_hash(value),
        created_parents: 0,
        created_file: false,
        created_dirs: Vec::new(),
        blank: None,
        app_keys: Vec::new(),
        app_own: Vec::new(),
    })
}

/// A file of an installer that goes as a whole.
fn whole(file: std::path::PathBuf) -> Option<UndoEntry> {
    let bytes = std::fs::read(&file).ok()?;
    Some(entry(
        EARLIER_STEP,
        Undo::File(FileUndo {
            path: file,
            replaced: FilePrior::Absent { absent: true },
            wrote: Some(bytes_hash(&bytes)),
            created_dirs: Vec::new(),
        }),
    ))
}

/// The installers' copies of their own profiles that have a credential in
/// them: of the setup's own, and of those under an id of before that are
/// `ours`, which an installer of now copied and then deleted.
fn copies(library: &std::path::Path, ours: &dyn Fn(&Document) -> bool) -> Vec<UndoEntry> {
    let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(library)
        .into_iter()
        .flatten()
        .flatten()
        .map(|file| file.path())
        .filter(|file| {
            let id = file
                .file_name()
                .and_then(std::ffi::OsStr::to_str)
                .and_then(|name| name.strip_suffix(BACKUP)?.strip_suffix(".json"));
            id.filter(|id| super::is_uuid(id)).is_some_and(|id| {
                read(file).is_some_and(|profile| {
                    (id == PROFILE_ID || (is_an_id_of_before(id, &profile) && ours(&profile)))
                        && KEYS_OF_THE_INSTALLER
                            .iter()
                            .any(|(name, _, _)| profile.get(&key(name)).is_some())
                })
            })
        })
        .collect();
    files.sort();
    files.into_iter().filter_map(whole).collect()
}

/// The credentials in the clear in the setup's own profile, and in the
/// installers' copies.
fn credentials(library: &std::path::Path, ours: &dyn Fn(&Document) -> bool) -> Vec<UndoEntry> {
    let profile = library.join(format!("{PROFILE_ID}.json"));
    let document = read(&profile);
    KEYS_OF_THE_INSTALLER
        .iter()
        .filter_map(|(name, step, part)| {
            let value = document.as_ref()?.get(&key(name))?;
            Some(UndoEntry {
                part: Some(*part),
                ..entry(step, set(profile.clone(), name, value))
            })
        })
        .chain(copies(library, ours))
        .collect()
}

/// The profile `id` of an installer as the applied one. A profile under an
/// id of before is no file of a plan: it goes as the installer wrote it,
/// with the credential in it. `previous`: what was applied before.
fn applied_profile(library: &std::path::Path, id: &str, previous: Option<&str>) -> Vec<UndoEntry> {
    let listed = entry(
        PROFILE_STEP,
        Undo::ClaudeDesktopProfile(DesktopProfileEntry {
            meta: library.join("_meta.json"),
            id: id.to_owned(),
            previous_applied: previous.map(str::to_owned),
            created_file: false,
            created_dirs: Vec::new(),
        }),
    );
    let mut entries = vec![listed];
    if id != PROFILE_ID {
        entries.extend(whole(library.join(format!("{id}.json"))));
    }
    entries
}

/// What Archestra's installer for Claude Desktop left that a new setup
/// must not leave as it is, as the entries of a setup from before
/// receipts: the credentials that the installer wrote into the setup's
/// profile in the clear, and what holds Desktop in its third-party mode
/// (the profile as the applied one, and the mode).
///
/// A connect takes them over ([`in_the_way`]). A plan with the LLM proxy
/// has a step for each place. A plan without it has none: the entries then
/// go once the new setup is in place, or Desktop would stay on the
/// installer's profile, send its credential, and never read the local
/// server that such a plan writes.
///
/// The mode and the list are the installer's only while a profile of the
/// installer is the applied one: the setup's own ([`PROFILE_ID`]), or one
/// that the first installers named by an address of the setup, which goes
/// as a whole. A third-party mode with another profile is the person's
/// own, and stays.
///
/// The profile that was applied before comes back when these entries go, by
/// `had`: the entry of a receipt for the setup's profile. With none, no
/// profile is applied then. The copies that an installer made of the list
/// and the settings do not tell: they are of its first run, and the person
/// can have changed their mind since.
///
/// `ours`: a profile is of the deployment at hand.
fn of_installer(
    dir: &std::path::Path,
    had: Option<&DesktopProfileEntry>,
    ours: &dyn Fn(&Document) -> bool,
) -> Vec<UndoEntry> {
    let library = dir.join(LIBRARY);
    let applied = applied_of_archestra(&library);
    let mut entries = Vec::new();
    if let Some(id) = &applied {
        entries.extend(applied_profile(
            &library,
            id,
            had.and_then(|had| had.previous_applied.as_deref()),
        ));
    }
    entries.extend(credentials(&library, ours));
    let config = dir.join(APP_CONFIG);
    let mode = read(&config)
        .and_then(|document| document.get(&key(MODE)).cloned())
        .filter(|mode| applied.is_some() && mode.as_str() == Some(THIRD_PARTY));
    if let Some(value) = mode {
        entries.push(entry(MODE_STEP, set(config, MODE, &value)));
    }
    entries
}

const UNKNOWN_FORM: &str = "Claude Desktop's list of profiles has a form archestra does not know, so nothing in it was changed";

fn key(name: &str) -> Vec<String> {
    vec![name.to_owned()]
}

fn id_of(entry: &Value) -> Option<&str> {
    entry.get("id").and_then(Value::as_str)
}

/// The list has the profile, and it is the applied one.
fn is_applied(document: &Document, id: &str) -> bool {
    document.get(&key(APPLIED)).and_then(Value::as_str) == Some(id)
        && document
            .get(&key(ENTRIES))
            .and_then(Value::as_array)
            .is_some_and(|entries| entries.iter().any(|entry| id_of(entry) == Some(id)))
}

pub(crate) fn apply(
    step: &Step,
    profile: &DesktopProfile,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let meta = desktop_dir(cx.paths)?.join(LIBRARY).join("_meta.json");
    let json_error = StepError::json(&meta);
    // The entry of the setup's own profile, or the one of a profile of
    // before that this one takes the place of.
    let olds: Vec<&DesktopProfileEntry> = cx
        .old
        .iter()
        .filter_map(|entry| match &entry.undo {
            Undo::ClaudeDesktopProfile(old) if old.meta == meta => Some(old),
            _ => None,
        })
        .collect();
    let old = olds
        .iter()
        .find(|old| old.id == profile.profile_id)
        .or(olds.first())
        .map(|old| (*old).clone());
    edit::json_edit(
        &cx.edit,
        &meta,
        lock_for(cx.paths, &meta),
        |document, snapshot, created| {
            let current = match document.get(&key(ENTRIES)) {
                None => Vec::new(),
                Some(Value::Array(entries)) => entries.clone(),
                Some(_) => return Err(StepError::Failed(UNKNOWN_FORM.to_owned())),
            };
            let line = json!({ "id": profile.profile_id, "name": profile.name });
            // The profile of the earlier setup under an id of before (the
            // first installers named it otherwise) leaves the list: the
            // setup has one profile.
            let of_before = |entry: &Value| {
                id_of(entry).is_some_and(|id| {
                    id != profile.profile_id && olds.iter().any(|old| old.id == id)
                })
            };
            let mut next: Vec<Value> = current
                .iter()
                .filter(|entry| !of_before(entry))
                .map(|entry| {
                    if id_of(entry) == Some(profile.profile_id.as_str()) {
                        line.clone()
                    } else {
                        entry.clone()
                    }
                })
                .collect();
            if !next.contains(&line) {
                next.push(line);
            }
            let applied = document.get(&key(APPLIED)).and_then(Value::as_str);
            let mut doc = document.clone();
            if next != current || document.get(&key(ENTRIES)).is_none() {
                doc = doc
                    .set(&key(ENTRIES), &Value::Array(next))
                    .map_err(&json_error)?;
            }
            if applied != Some(profile.profile_id.as_str()) {
                doc = doc
                    .set(&key(APPLIED), &json!(profile.profile_id))
                    .map_err(&json_error)?;
            }
            let entry = DesktopProfileEntry {
                meta: meta.clone(),
                id: profile.profile_id.clone(),
                // What was applied before the first setup: never the
                // setup's own profile.
                previous_applied: match &old {
                    Some(old) => old.previous_applied.clone(),
                    None => applied
                        .filter(|id| *id != profile.profile_id)
                        .map(str::to_owned),
                },
                created_file: old
                    .as_ref()
                    .map_or(snapshot.bytes.is_none(), |old| old.created_file),
                created_dirs: old
                    .as_ref()
                    .map_or_else(|| created.to_vec(), |old| old.created_dirs.clone()),
            };
            let changed = doc.text() != document.text();
            // A rollback puts the list back as the run found it.
            let before = changed.then(|| {
                Undo::File(FileUndo {
                    path: meta.clone(),
                    replaced: FilePrior::of(snapshot),
                    wrote: Some(bytes_hash(doc.text().as_bytes())),
                    created_dirs: created.to_vec(),
                })
            });
            let change = if changed {
                JsonChange::write(doc)
            } else {
                JsonChange::Keep
            };
            Ok((
                change,
                vec![journal_change(
                    step,
                    before,
                    Some(Undo::ClaudeDesktopProfile(entry)),
                )],
            ))
        },
        |entries| record(entries),
        |document, _| is_applied(document, &profile.profile_id),
    )
}

pub(crate) fn holds(profile: &DesktopProfile, cx: &StepCx<'_>) -> bool {
    desktop_dir(cx.paths)
        .ok()
        .and_then(|dir| std::fs::read(dir.join(LIBRARY).join("_meta.json")).ok())
        .and_then(|bytes| Document::parse(&bytes).ok())
        .is_some_and(|document| is_applied(&document, &profile.profile_id))
}

/// Takes the setup's profile off the list, and applies again the profile
/// that was applied before the first setup when the list still has it. A
/// list that the setup made, and that has nothing else left, goes with its
/// folders. What the undo takes out is journaled as a whole-file entry,
/// which puts the list back as it was before the undo.
pub(crate) fn undo(
    e: &DesktopProfileEntry,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let json_error = StepError::json(&e.meta);
    let (_, deleted) = edit::json_edit(
        &cx.edit,
        &e.meta,
        cx.lock_for(&e.meta),
        |document, snapshot, _| {
            let mut doc = document.clone();
            let listed = document.get(&key(ENTRIES)).and_then(Value::as_array);
            let rest: Vec<Value> = listed
                .into_iter()
                .flatten()
                .filter(|entry| id_of(entry) != Some(e.id.as_str()))
                .cloned()
                .collect();
            if listed.is_some_and(|listed| listed.len() != rest.len()) {
                doc = doc
                    .set(&key(ENTRIES), &Value::Array(rest.clone()))
                    .map_err(&json_error)?;
            }
            if document.get(&key(APPLIED)).and_then(Value::as_str) == Some(e.id.as_str()) {
                let back = e
                    .previous_applied
                    .as_deref()
                    .filter(|previous| rest.iter().any(|entry| id_of(entry) == Some(*previous)));
                doc = match back {
                    Some(previous) => doc.set(&key(APPLIED), &json!(previous)),
                    None => doc.remove(&key(APPLIED)),
                }
                .map_err(&json_error)?;
            }
            if doc.text() == document.text() {
                return Ok((JsonChange::Keep, (Vec::new(), false)));
            }
            let nothing_left = doc.value().as_object().is_some_and(|object| {
                object
                    .iter()
                    .all(|(name, value)| name == ENTRIES && value == &json!([]))
            });
            let delete = e.created_file && nothing_left;
            let back = reverse(Undo::File(FileUndo {
                path: e.meta.clone(),
                replaced: FilePrior::of(snapshot),
                wrote: (!delete).then(|| bytes_hash(doc.text().as_bytes())),
                created_dirs: Vec::new(),
            }));
            let change = if delete {
                JsonChange::Delete
            } else {
                JsonChange::write(doc)
            };
            Ok((change, (vec![back], delete)))
        },
        |(back, _)| journal(back.clone()),
        |document, (_, delete)| *delete || !is_applied(document, &e.id),
    )?;
    if deleted || !e.meta.exists() {
        files::remove_empty_folders(&e.created_dirs);
    }
    Ok(Undone::default())
}
