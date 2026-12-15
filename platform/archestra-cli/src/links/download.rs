//! Where a downloaded program file came from: the record that the browser
//! and the system keep with the file, and the connect run in it. The
//! Connect page downloads the program from an address that carries the run
//! of its click, so the first run of the download can go on with that
//! connect, with no second click on the page.
//!
//! - Windows: the `Zone.Identifier` stream of the file, its `HostUrl=`
//!   line. Not every download has one.
//! - macOS: the `com.apple.metadata:kMDItemWhereFroms` attribute, a binary
//!   property list of the addresses (the file's, then the page's).
//! - Linux: none.
//!
//! Only an address of one shape counts:
//! `http(s)://<origin>/api/archestra-cli/<target>?run=<run>`, where the
//! origin passes the check of a link's address. Anything else is ignored
//! with no word. A record names an Archestra no more than a link does: the
//! person is asked the same way before an Archestra this computer does not
//! know is added.

use std::path::Path;

use super::{is_run_id, origin};

/// The connect run of a download, and the Archestra it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadRun {
    pub base_url: String,
    pub run: String,
}

/// The most of a record that is read.
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
const MAX_RECORD: usize = 64 * 1024;

/// The longest address that counts.
const MAX_ADDRESS: usize = 2048;

/// The addresses that this computer keeps of where `program` was
/// downloaded from. None on Linux, and none when there is no record.
pub fn record_of(program: &Path) -> Vec<String> {
    #[cfg(windows)]
    {
        windows_record(program)
    }
    #[cfg(target_os = "macos")]
    {
        macos_record(program)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = program;
        Vec::new()
    }
}

/// The first address with the shape above, as a run.
pub fn run_of(addresses: &[String]) -> Option<DownloadRun> {
    addresses.iter().find_map(|address| run_of_address(address))
}

fn run_of_address(address: &str) -> Option<DownloadRun> {
    if address.len() > MAX_ADDRESS {
        return None;
    }
    let url = reqwest::Url::parse(address).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.fragment().is_some() {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.collect();
    // The program file, or the macOS app (`<target>/app`, its disk image).
    let (["api", "archestra-cli", target] | ["api", "archestra-cli", target, "app"]) =
        segments.as_slice()
    else {
        return None;
    };
    let target_ok = !target.is_empty()
        && target
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte));
    // The query exactly as the page writes it: one `run`, not encoded.
    let run = url.query()?.strip_prefix("run=")?;
    if !target_ok || !is_run_id(run) {
        return None;
    }
    Some(DownloadRun {
        base_url: origin(address).ok()?,
        run: run.to_owned(),
    })
}

/// The `HostUrl` of a `Zone.Identifier` stream: where the file came from.
/// Browsers write it as text, some as UTF-16.
pub fn host_url_of_zone(bytes: &[u8]) -> Option<String> {
    let text = match bytes {
        [0xFF, 0xFE, rest @ ..] => {
            let units: Vec<u16> = rest
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16_lossy(&units)
        }
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    };
    text.lines().find_map(|line| {
        let (name, value) = line.trim().split_once('=')?;
        name.trim()
            .eq_ignore_ascii_case("HostUrl")
            .then(|| value.trim().to_owned())
    })
}

/// The strings of the binary property list (`bplist00`) of
/// `kMDItemWhereFroms`: an array of strings, or one string. Anything else
/// gives none.
pub fn where_froms(bytes: &[u8]) -> Vec<String> {
    where_froms_of(bytes).unwrap_or_default()
}

/// The most strings read of one list.
const MAX_STRINGS: usize = 16;

fn where_froms_of(bytes: &[u8]) -> Option<Vec<String>> {
    const TRAILER: usize = 32;
    if bytes.len() < 8 + TRAILER || !bytes.starts_with(b"bplist00") {
        return None;
    }
    let trailer = &bytes[bytes.len() - TRAILER..];
    let offset_size = usize::from(trailer[6]);
    let reference_size = usize::from(trailer[7]);
    let objects = number(&trailer[8..16])?;
    let top = number(&trailer[16..24])?;
    let table = number(&trailer[24..32])?;
    if !(1..=8).contains(&offset_size) || !(1..=8).contains(&reference_size) || top >= objects {
        return None;
    }
    let offset_of = |index: usize| -> Option<usize> {
        if index >= objects {
            return None;
        }
        let at = table.checked_add(index.checked_mul(offset_size)?)?;
        number(bytes.get(at..at.checked_add(offset_size)?)?)
    };
    let at = offset_of(top)?;
    match bytes.get(at)? >> 4 {
        0x5 | 0x6 => Some(vec![string_at(bytes, at)?]),
        0xA => {
            let (count, start) = length_at(bytes, at)?;
            let mut strings = Vec::new();
            for index in 0..count.min(MAX_STRINGS) {
                let reference = start.checked_add(index.checked_mul(reference_size)?)?;
                let object = number(bytes.get(reference..reference.checked_add(reference_size)?)?)?;
                if let Some(text) = offset_of(object).and_then(|at| string_at(bytes, at)) {
                    strings.push(text);
                }
            }
            Some(strings)
        }
        _ => None,
    }
}

/// The count of the object at `at`, and where its content starts. A count
/// of 15 or more follows the marker as an integer object.
fn length_at(bytes: &[u8], at: usize) -> Option<(usize, usize)> {
    let info = usize::from(bytes.get(at)? & 0x0F);
    if info != 0x0F {
        return Some((info, at.checked_add(1)?));
    }
    let integer = *bytes.get(at.checked_add(1)?)?;
    if integer >> 4 != 0x1 {
        return None;
    }
    let size = 1usize.checked_shl(u32::from(integer & 0x0F))?;
    let start = at.checked_add(2)?;
    let count = number(bytes.get(start..start.checked_add(size)?)?)?;
    Some((count, start.checked_add(size)?))
}

/// An ASCII (`0x5_`) or UTF-16 (`0x6_`) string object.
fn string_at(bytes: &[u8], at: usize) -> Option<String> {
    let kind = bytes.get(at)? >> 4;
    let (count, start) = length_at(bytes, at)?;
    match kind {
        0x5 => {
            let text = bytes.get(start..start.checked_add(count)?)?;
            Some(String::from_utf8_lossy(text).into_owned())
        }
        0x6 => {
            let text = bytes.get(start..start.checked_add(count.checked_mul(2)?)?)?;
            let units: Vec<u16> = text
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16(&units).ok()
        }
        _ => None,
    }
}

/// A big-endian unsigned number of at most 8 bytes.
fn number(bytes: &[u8]) -> Option<usize> {
    if bytes.len() > 8 {
        return None;
    }
    let value = bytes
        .iter()
        .fold(0u64, |value, byte| (value << 8) | u64::from(*byte));
    usize::try_from(value).ok()
}

#[cfg(windows)]
fn windows_record(program: &Path) -> Vec<String> {
    use std::io::Read;

    let mut stream = program.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    let mut bytes = Vec::new();
    let read = std::fs::File::open(std::path::PathBuf::from(stream))
        .and_then(|file| file.take(MAX_RECORD as u64).read_to_end(&mut bytes));
    match read {
        Ok(_) => host_url_of_zone(&bytes).into_iter().collect(),
        Err(error) => {
            tracing::debug!(%error, "the program file has no record of its download");
            Vec::new()
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_record(program: &Path) -> Vec<String> {
    let mut buffer = vec![0u8; MAX_RECORD];
    match rustix::fs::getxattr(
        program,
        "com.apple.metadata:kMDItemWhereFroms",
        &mut buffer[..],
    ) {
        Ok(length) => where_froms(&buffer[..length.min(MAX_RECORD)]),
        Err(error) => {
            tracing::debug!(%error, "the program file has no record of its download");
            Vec::new()
        }
    }
}

/// The record of the disk image that the macOS app `app` came on. The
/// browser keeps the record with the disk image file only: the app on it,
/// and a copy dragged to Applications, have none. The image is found among
/// the attached ones (`hdiutil info`): the one that holds `app`, else each
/// one with an app of the same name at the top, the person having dragged
/// it from there or started it from a copy macOS made (App Translocation).
/// None when no such image is attached any more.
#[cfg(target_os = "macos")]
pub fn disk_image_record_of(app: &Path) -> Vec<String> {
    use std::process::{Command, Stdio};

    let Some(name) = app.file_name() else {
        return Vec::new();
    };
    let listed = Command::new("hdiutil")
        .args(["info", "-plist"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    let Some(listed) = listed.ok().filter(|output| output.status.success()) else {
        return Vec::new();
    };
    let converted = Command::new("plutil")
        .args(["-convert", "json", "-o", "-", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .and_then(|mut child| {
            use std::io::Write as _;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(&listed.stdout)?;
            }
            child.wait_with_output()
        });
    let Some(converted) = converted.ok().filter(|output| output.status.success()) else {
        return Vec::new();
    };
    let Ok(info) = serde_json::from_slice(&converted.stdout) else {
        return Vec::new();
    };
    disk_images_of_app(&info, app, |mount| mount.join(name).is_dir())
        .iter()
        .flat_map(|image| macos_record(image))
        .collect()
}

/// The image files of `hdiutil info -plist` (as JSON) that `app` may have
/// come on: the one mounted where `app` is, first, then each one whose
/// volume `has_app`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn disk_images_of_app(
    info: &serde_json::Value,
    app: &Path,
    has_app: impl Fn(&Path) -> bool,
) -> Vec<std::path::PathBuf> {
    let mut holding = Vec::new();
    let mut others = Vec::new();
    for image in info["images"].as_array().into_iter().flatten() {
        let Some(path) = image["image-path"].as_str() else {
            continue;
        };
        let mounts = image["system-entities"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entity| entity["mount-point"].as_str())
            .map(Path::new);
        for mount in mounts {
            if app.starts_with(mount) {
                holding.push(path.into());
            } else if has_app(mount) {
                others.push(path.into());
            }
        }
    }
    holding.extend(others);
    holding.dedup();
    holding
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    const RUN: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn the_disk_image_of_the_app_comes_first_then_others_with_the_app() {
        let info = serde_json::json!({"images": [
            {"image-path": "/Users/me/Downloads/Other.dmg",
             "system-entities": [{}, {"mount-point": "/Volumes/Other"}]},
            {"image-path": "/Users/me/Downloads/Archestra (1).dmg",
             "system-entities": [{"mount-point": "/Volumes/Archestra 1"}]},
            {"image-path": "/Users/me/Downloads/Archestra.dmg",
             "system-entities": [{}, {"mount-point": "/Volumes/Archestra"}]},
            {"system-entities": [{"mount-point": "/Volumes/No file"}]},
        ]});
        let has_app = |mount: &Path| mount.to_string_lossy().starts_with("/Volumes/Archestra");
        // Started from the image itself.
        assert_eq!(
            disk_images_of_app(
                &info,
                Path::new("/Volumes/Archestra/Archestra.app"),
                has_app
            ),
            [
                PathBuf::from("/Users/me/Downloads/Archestra.dmg"),
                PathBuf::from("/Users/me/Downloads/Archestra (1).dmg"),
            ]
        );
        // Dragged to Applications: each image with the app.
        assert_eq!(
            disk_images_of_app(&info, Path::new("/Applications/Archestra.app"), has_app),
            [
                PathBuf::from("/Users/me/Downloads/Archestra (1).dmg"),
                PathBuf::from("/Users/me/Downloads/Archestra.dmg"),
            ]
        );
        assert!(
            disk_images_of_app(&serde_json::json!({}), Path::new("/x.app"), has_app).is_empty()
        );
    }

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).expect("hex"))
            .collect()
    }

    fn run_of_one(address: &str) -> Option<DownloadRun> {
        run_of(&[address.to_owned()])
    }

    #[test]
    fn only_the_address_of_a_download_with_a_run_counts() {
        assert_eq!(
            run_of_one(&format!(
                "https://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}"
            )),
            Some(DownloadRun {
                base_url: "https://acme.example.com".to_owned(),
                run: RUN.to_owned(),
            })
        );
        assert_eq!(
            run_of_one(&format!(
                "http://localhost:3000/api/archestra-cli/darwin-arm64?run={RUN}"
            )),
            Some(DownloadRun {
                base_url: "http://localhost:3000".to_owned(),
                run: RUN.to_owned(),
            })
        );
        // The macOS app's disk image, from its own address.
        assert_eq!(
            run_of_one(&format!(
                "https://acme.example.com/api/archestra-cli/darwin-arm64/app?run={RUN}"
            )),
            Some(DownloadRun {
                base_url: "https://acme.example.com".to_owned(),
                run: RUN.to_owned(),
            })
        );
        // The first address that counts: the page's own address is not one.
        assert_eq!(
            run_of(&[
                "https://acme.example.com/connection?clientId=claude-code".to_owned(),
                format!("https://acme.example.com/api/archestra-cli/linux-x86_64?run={RUN}"),
            ])
            .map(|found| found.run),
            Some(RUN.to_owned())
        );
        for address in [
            // A download of before: no run.
            "https://acme.example.com/api/archestra-cli/windows-x86_64".to_owned(),
            // Another shape.
            format!("https://acme.example.com/api/archestra-cli/windows-x86_64/x?run={RUN}"),
            format!("https://acme.example.com/api/archestra-cli/darwin-arm64/app/x?run={RUN}"),
            format!("https://acme.example.com/download/windows-x86_64?run={RUN}"),
            format!("https://acme.example.com/api/archestra-cli/?run={RUN}"),
            format!("https://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}&x=1"),
            format!("https://acme.example.com/api/archestra-cli/windows-x86_64?x=1&run={RUN}"),
            format!("https://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}#top"),
            format!(
                "https://acme.example.com/api/archestra-cli/windows-x86_64?run={}",
                RUN.to_uppercase()
            ),
            "https://acme.example.com/api/archestra-cli/windows-x86_64?run=0123".to_owned(),
            // An address a link would not take: plain http elsewhere, a user.
            format!("http://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}"),
            format!("https://me@acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}"),
            format!("file:///C:/api/archestra-cli/windows-x86_64?run={RUN}"),
            format!("ftp://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}"),
            "not an address".to_owned(),
            String::new(),
        ] {
            assert_eq!(run_of_one(&address), None, "{address}");
        }
        assert_eq!(run_of(&[]), None);
    }

    #[test]
    fn the_zone_identifier_stream_gives_its_host_url() {
        let stream = format!(
            "[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://acme.example.com/connection?clientId=claude-code\r\nHostUrl=https://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}\r\n"
        );
        let expected =
            format!("https://acme.example.com/api/archestra-cli/windows-x86_64?run={RUN}");
        assert_eq!(
            host_url_of_zone(stream.as_bytes()).as_deref(),
            Some(expected.as_str())
        );
        // The same as UTF-16 with its mark, and as UTF-8 with its mark.
        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend(stream.encode_utf16().flat_map(u16::to_le_bytes));
        assert_eq!(host_url_of_zone(&utf16).as_deref(), Some(expected.as_str()));
        let mut marked = vec![0xEF, 0xBB, 0xBF];
        marked.extend(stream.as_bytes());
        assert_eq!(
            host_url_of_zone(&marked).as_deref(),
            Some(expected.as_str())
        );
        // A stream with no address: a file copied from a share, say.
        assert_eq!(host_url_of_zone(b"[ZoneTransfer]\r\nZoneId=3\r\n"), None);
        assert_eq!(host_url_of_zone(b""), None);
    }

    /// Lists that Python's `plistlib` wrote (`FMT_BINARY`): another
    /// writer than this reader.
    #[test]
    fn the_where_froms_list_gives_its_addresses() {
        let list = hex(
            "62706c6973743030a201025f105c68747470733a2f2f61636d652e6578616d706c652e636f6d2f6170692f6172636865737472612d636c692f64617277696e2d61726d36343f72756e3d30313233343536373839616263646566303132333435363738396162636465665f103868747470733a2f2f61636d652e6578616d706c652e636f6d2f636f6e6e656374696f6e3f636c69656e7449643d636c617564652d636f6465080b6a00000000000001010000000000000003000000000000000000000000000000a5",
        );
        let addresses = where_froms(&list);
        assert_eq!(
            addresses,
            [
                format!("https://acme.example.com/api/archestra-cli/darwin-arm64?run={RUN}"),
                "https://acme.example.com/connection?clientId=claude-code".to_owned(),
            ]
        );
        assert_eq!(
            run_of(&addresses).map(|found| found.base_url),
            Some("https://acme.example.com".to_owned())
        );
        // A string that is not ASCII is UTF-16.
        let unicode = hex(
            "62706c6973743030a201026f101a00680074007400700073003a002f002f00630061006600e9002e006500780061006d0070006c0065002e0063006f006d002f00785f101668747470733a2f2f622e6578616d706c652e636f6d2f080b42000000000000010100000000000000030000000000000000000000000000005b",
        );
        assert_eq!(
            where_froms(&unicode),
            ["https://café.example.com/x", "https://b.example.com/"]
        );
        // One string alone.
        let one = hex(
            "62706c69737430305f105968747470733a2f2f612e6578616d706c652e636f6d2f6170692f6172636865737472612d636c692f6c696e75782d7838365f36343f72756e3d3031323334353637383961626364656630313233343536373839616263646566080000000000000101000000000000000100000000000000000000000000000064",
        );
        assert_eq!(
            where_froms(&one),
            [format!(
                "https://a.example.com/api/archestra-cli/linux-x86_64?run={RUN}"
            )]
        );
        // Not a list of this kind, cut short, or broken: nothing.
        assert!(where_froms(b"bplist00").is_empty());
        assert!(where_froms(&list[..list.len() - 1]).is_empty());
        assert!(where_froms(&list[..60]).is_empty());
        let mut broken = list.clone();
        let at = broken.len() - 9;
        broken[at] = 0xFF;
        assert!(where_froms(&broken).is_empty());
        assert!(where_froms(b"<?xml version=\"1.0\"?><plist/>").is_empty());
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    #[test]
    fn linux_keeps_no_record() {
        assert!(record_of(Path::new("/bin/sh")).is_empty());
    }
}
