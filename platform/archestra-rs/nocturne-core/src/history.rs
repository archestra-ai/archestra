//! A Grouper handle is only for display. Durable membership uses the record
//! and entry ids, and prior processing additionally names the content hash.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryNames {
    /// Names assigned before hydrating additional historical records.
    pub reserved: BTreeSet<String>,
    pub names: Vec<String>,
}

impl EntryNames {
    pub fn assign(mut self) -> Vec<String> {
        self.names
            .into_iter()
            .map(|id| {
                if self.reserved.insert(id.clone()) {
                    return id;
                }
                let short = id.split(':').next().unwrap_or_default();
                let local = id.rsplit(':').next().unwrap_or_default();
                for n in 2.. {
                    let other = format!("{short}~{n}:{local}");
                    if self.reserved.insert(other.clone()) {
                        return other;
                    }
                }
                unreachable!()
            })
            .collect()
    }
}

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Sample {
    pub link: String,
    pub hash: String,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct History {
    pub grouped: BTreeSet<String>,
    pub seen: Vec<String>,
    pub sample: Vec<Sample>,
}
#[derive(Default, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Partition {
    pub earlier: Vec<usize>,
    pub unseen: Vec<usize>,
}

impl History {
    pub fn partition(&self) -> Partition {
        let seen: BTreeSet<_> = self.seen.iter().collect();
        let mut result = Partition::default();
        for (i, entry) in self.sample.iter().enumerate() {
            if self.grouped.contains(&entry.link) {
                continue;
            }
            if seen.contains(&entry.key()) {
                result.earlier.push(i);
            } else {
                result.unseen.push(i);
            }
        }
        result
    }
}

impl Sample {
    pub fn key(&self) -> String {
        format!("{}:{}", self.link, self.hash)
    }
}

/// Only committed rows count towards the next run. Each host supplies
/// records that still stand at publication time, including grouped ones.
pub fn remember(previous: Vec<String>, standing: Vec<Sample>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    previous
        .into_iter()
        .chain(standing.into_iter().map(|e| e.key()))
        .filter(|s| seen.insert(s.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_same_name_can_mean_different_content_but_a_grouped_link_is_not_regrouped() {
        let names = EntryNames {
            reserved: BTreeSet::from(["session1:p0".into()]),
            names: vec!["session1:p0".into(), "session1:p0".into()],
        };
        assert_eq!(names.assign(), ["session1~2:p0", "session1~3:p0"]);
        let sample = |link: &str, hash: &str| Sample {
            link: link.into(),
            hash: hash.into(),
        };
        let input = History {
            grouped: BTreeSet::from(["b".into()]),
            seen: vec!["a:0".into(), "c:0".into()],
            sample: vec![sample("a", "0"), sample("b", "0"), sample("c", "1")],
        };
        let partition = input.partition();
        assert_eq!(partition.unseen, [2]);
        assert_eq!(partition.earlier, [0]);
        assert_eq!(
            remember(input.seen, input.sample),
            ["a:0", "c:0", "b:0", "c:1"]
        );
    }
}
