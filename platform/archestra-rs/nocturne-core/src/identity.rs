//! An entry id identifies one version of an observation for the life of its record.
//! Hosts retain their existing content hash formats, including on upgrades.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryIdentity {
    pub id: String,
    pub hash: String,
}
#[derive(Clone, Copy, Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum EntryPrefix {
    #[serde(rename = "t")]
    Task,
    #[serde(rename = "p")]
    Problem,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct AssignEntries {
    pub kind: EntryPrefix,
    pub floor: u32,
    pub before: Vec<EntryIdentity>,
    pub after: Vec<EntryIdentity>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct AssignedEntries {
    pub ids: Vec<String>,
    pub kept: Vec<String>,
    pub floor: u32,
}

impl AssignEntries {
    /// Match identical content first (including repeated observations), then reserve
    /// unused model ids before allocating replacements for every remaining collision.
    pub fn assign(self) -> Result<AssignedEntries, &'static str> {
        let prefix = match self.kind {
            EntryPrefix::Task => 't',
            EntryPrefix::Problem => 'p',
        };
        let number = |id: &str| {
            id.strip_prefix(prefix)
                .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse::<u32>().ok())
        };
        let mut by_hash = BTreeMap::<_, VecDeque<_>>::new();
        let floor = self.floor;
        for entry in self.before {
            by_hash.entry(entry.hash).or_default().push_back(entry.id);
        }
        let mut ids: Vec<_> = self
            .after
            .iter()
            .map(|e| by_hash.get_mut(&e.hash).and_then(VecDeque::pop_front))
            .collect();
        let kept: Vec<_> = ids.iter().flatten().cloned().collect();
        let mut taken: BTreeSet<_> = kept.iter().cloned().collect();
        // The host already accounts for retired entries in its persisted
        // floor. A retained id can raise the next free slot independently.
        let mut next = floor;
        for id in &kept {
            if let Some(n) = number(id) {
                next = next.max(n.checked_add(1).ok_or("entry ids exhausted")?);
            }
        }
        for (slot, entry) in ids.iter_mut().zip(self.after) {
            if slot.is_none()
                && let Some(n) = number(&entry.id)
                && n >= floor
                && taken.insert(entry.id.clone())
            {
                next = next.max(n.checked_add(1).ok_or("entry ids exhausted")?);
                *slot = Some(entry.id);
            }
        }
        let ids = ids
            .into_iter()
            .map(|id| {
                if let Some(id) = id {
                    return Ok(id);
                }
                let id = format!("{prefix}{next}");
                next = next.checked_add(1).ok_or("entry ids exhausted")?;
                Ok(id)
            })
            .collect::<Result<_, &'static str>>()?;
        Ok(AssignedEntries {
            ids,
            kept,
            floor: next,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reorder_and_replace_preserves_only_matching_evidence() {
        let entry = |id: &str, hash: &str| EntryIdentity {
            id: id.into(),
            hash: hash.into(),
        };
        let assigned = AssignEntries {
            kind: EntryPrefix::Problem,
            floor: 4,
            before: vec![entry("p0", "vm"), entry("p1", "db"), entry("p2", "vm")],
            after: vec![
                entry("p0", "db"),
                entry("p1", "vm"),
                entry("p2", "other"),
                entry("p4", "new"),
            ],
        }
        .assign()
        .unwrap();
        assert_eq!(assigned.ids, ["p1", "p0", "p5", "p4"]);
        assert_eq!(assigned.kept, ["p1", "p0"]);
        assert_eq!(assigned.floor, 6);
    }
}
