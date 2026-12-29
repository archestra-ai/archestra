//! The weight `w(I)` of an insight, the token budget `B` it buys, and how far a file agents load
//! may grow. The coefficients and limits are hypotheses to tune by replay, so they live in
//! `WeightConfig`, not in constants.
//!
//! ```text
//! B    = max(1, S * w^gamma)                  // the size of a diff; S = max_tokens
//! L    = sigma * B + freed                    // the load a proposal may add; sigma = load_share
//! p    = (n + 1) / (M + 10)                   // n of the M corpus pieces ran the skill
//! c    = 1                                    // the price of a token: an always-on rule
//!      = eps + (1 - eps) * p                  //   a skill
//!      = (eps + (1 - eps) * p)^2              //   a skill's reference file
//! G(T) = min(B, L / c * exp(-c * T / D))      // net growth of a file of T tokens; D = decay_tokens
//! ```
//!
//! A token costs what it is loaded for. A rarely loaded skill still fills the context it is
//! loaded into, so its price falls to `eps`, never to 0; that also keeps `c^2 <= c <= 1`, so a
//! reference is never pressed harder than its skill, nor a skill harder than a rule, whatever
//! the corpus counted. There is no ceiling: every `D / c` tokens a file has cut its growth `e`
//! times. Only growth is pressed: a rewrite answers to `B` alone, so a full file can still be
//! corrected and compressed.
//!
//! `L` is one wallet for the whole proposal. What it takes out of other files is `freed`, at
//! their price and without the exponent: else one token out of a huge file would pay for a
//! whole skill.

use serde::{Deserialize, Serialize};

/// The severity feature: problems are not graded, so every insight scores as a minor one.
const SEVERITY: f64 = 0.40;

/// `N` supporting pieces out of `M` eligible pieces in the same repository and window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Support {
    pub supporting: u64,
    pub eligible: u64,
}

impl Support {
    fn ratio(self) -> f64 {
        match self.eligible {
            0 => 0.0,
            m => self.supporting as f64 / m as f64,
        }
    }
}

/// The friction counters of one supporting piece.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PieceFriction {
    pub tool_errors: u32,
    pub user_interruptions: u32,
}

impl PieceFriction {
    fn value(self) -> f64 {
        f64::from(self.tool_errors) + 2.0 * f64::from(self.user_interruptions)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct WeightInputs {
    pub support: Support,
    pub distinct_users: u32,
    pub distinct_days: u32,
    /// Days from the newest supporting piece to the run start.
    pub age_days: f64,
    /// One per supporting piece; none means no friction.
    pub frictions: Vec<PieceFriction>,
}

/// The linear combination of the features.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(default)]
pub struct Coefficients {
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub support: f64,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub severity: f64,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub spread: f64,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub friction: f64,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub recency: f64,
}

impl Default for Coefficients {
    fn default() -> Self {
        Self {
            support: 0.30,
            severity: 0.25,
            spread: 0.20,
            friction: 0.15,
            recency: 0.10,
        }
    }
}

/// A field the host leaves out keeps its default.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(default)]
pub struct WeightConfig {
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub coefficients: Coefficients,
    /// An insight below this weight gets no proposal.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub w_min: f64,
    /// The budget at `w = 1`, in estimated tokens.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub max_tokens: u32,
    /// Convexity of `B(w)`: low weights buy disproportionately few tokens.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub gamma: f64,
    /// `eps`: the price of a token in a skill no session ran, of one every session loads.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub load_floor: f64,
    /// `sigma`: the tokens every session loads a proposal may add, as a share of its budget.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub load_share: f64,
    /// `D`: how many always-loaded tokens of a file cut its growth `e` times.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub decay_tokens: u32,
}

impl Default for WeightConfig {
    fn default() -> Self {
        Self {
            coefficients: Coefficients::default(),
            w_min: 0.20,
            max_tokens: 3_000,
            gamma: 1.5,
            load_floor: 0.25,
            load_share: 0.125,
            decay_tokens: 1_500,
        }
    }
}

#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum WeightError {
    #[error("age_days is not a finite number: {0}")]
    NonFiniteAge(f64),
    #[error("a weight must be a number in [0, 1], got {0}")]
    OutOfRange(f64),
    #[error("invalid weight config: {0}")]
    InvalidConfig(&'static str),
}

impl WeightConfig {
    /// Check the config the host passed before using it.
    pub fn validate(&self) -> Result<(), WeightError> {
        let c = self.coefficients;
        let coefficients = [c.support, c.severity, c.spread, c.friction, c.recency];
        if coefficients.iter().any(|x| !x.is_finite() || *x < 0.0) {
            return Err(WeightError::InvalidConfig(
                "coefficients must be finite and >= 0",
            ));
        }
        if !(0.0..=1.0).contains(&self.w_min) {
            return Err(WeightError::InvalidConfig("w_min must be in [0, 1]"));
        }
        if self.max_tokens == 0 {
            return Err(WeightError::InvalidConfig("max_tokens must be >= 1"));
        }
        if !self.gamma.is_finite() || self.gamma < 1.0 {
            return Err(WeightError::InvalidConfig("gamma must be finite and >= 1"));
        }
        if !(self.load_floor > 0.0 && self.load_floor <= 1.0) {
            return Err(WeightError::InvalidConfig("load_floor must be in (0, 1]"));
        }
        if !(self.load_share > 0.0 && self.load_share <= 1.0) {
            return Err(WeightError::InvalidConfig("load_share must be in (0, 1]"));
        }
        if self.decay_tokens == 0 {
            return Err(WeightError::InvalidConfig("decay_tokens must be >= 1"));
        }
        Ok(())
    }

    /// `B = max(1, round(max_tokens * w^gamma))`.
    pub fn budget(&self, w: Weight) -> TokenBudget {
        let b = f64::from(self.max_tokens) * w.0.powf(self.gamma);
        // `as` saturates; b is within [0, max_tokens] for a valid config.
        TokenBudget((b.round() as u32).max(1))
    }

    /// `c`: what a token of a file so loaded costs, of one every session loads.
    pub fn price(&self, load: ContextLoad) -> f64 {
        let eps = self.load_floor;
        let skill = |ran: SkillRuns| eps + (1.0 - eps) * ran.frequency();
        match load {
            ContextLoad::Always => 1.0,
            ContextLoad::Folder(ran) => eps + (1.0 - eps) * ran.at_most(),
            ContextLoad::Skill(ran) => skill(ran),
            ContextLoad::Reference(ran) => skill(ran).powi(2),
        }
    }

    /// How `load` presses on a file's growth.
    pub fn pressure(&self, load: ContextLoad) -> GrowthPressure {
        let price = self.price(load);
        GrowthPressure {
            share: self.load_share,
            price,
            decay: price / f64::from(self.decay_tokens),
        }
    }
}

/// When agents load a file into their context.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextLoad {
    /// Every session: a rule file.
    Always,
    /// The sessions that work under its folder: a nested rule file.
    Folder(SkillRuns),
    /// The sessions that run the skill: its `SKILL.md`.
    Skill(SkillRuns),
    /// Some of those: a file its `SKILL.md` routes to.
    Reference(SkillRuns),
}

/// `n` of the scope's `M` eligible pieces ran a skill; 0 for one that does not exist yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkillRuns {
    pub ran: u64,
    pub eligible: u64,
}

impl SkillRuns {
    /// Pieces assumed before any is seen, so a tiny corpus does not read one run as "always".
    pub(crate) const PRIOR_PIECES: u64 = 10;

    /// `p`, within (0, 1].
    fn frequency(self) -> f64 {
        let ran = self.ran.saturating_add(1) as f64;
        (ran / self.eligible.saturating_add(Self::PRIOR_PIECES) as f64).min(1.0)
    }

    /// `p` when the pieces assumed before any is seen all loaded it: a rule file is one every
    /// session loads until the corpus shows otherwise.
    fn at_most(self) -> f64 {
        let ran = self.ran.min(self.eligible) + Self::PRIOR_PIECES;
        ran as f64 / (self.eligible + Self::PRIOR_PIECES) as f64
    }
}

/// How the net growth a budget allows shrinks with the tokens a file already has.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GrowthPressure {
    /// The share of the budget that is load it may add.
    share: f64,
    /// What a token of the file costs of that load.
    price: f64,
    /// Per token the file has.
    decay: f64,
}

impl GrowthPressure {
    /// `G`: how many tokens a file of `base` tokens may grow by, net, on `budget`. `freed` is
    /// the load the proposal takes out elsewhere, less what it adds there.
    pub fn allowed_growth(self, budget: TokenBudget, base: u32, freed: f64) -> u32 {
        let load = f64::from(budget.0) * self.share + freed;
        let growth = load / self.price * (-self.decay * f64::from(base)).exp();
        // `as` saturates, rounds down and takes a negative one for 0.
        budget.0.min(growth as u32)
    }

    #[cfg(test)]
    pub(crate) fn of(share: f64, decay: f64) -> Self {
        Self {
            share,
            price: 1.0,
            decay,
        }
    }
}

/// `w(I)`, always within [0, 1].
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "f64", into = "f64")]
#[cfg_attr(feature = "ts", ts(as = "f64"))]
pub struct Weight(f64);

impl Weight {
    pub fn new(value: f64) -> Result<Self, WeightError> {
        match (0.0..=1.0).contains(&value) {
            true => Ok(Self(value)),
            false => Err(WeightError::OutOfRange(value)),
        }
    }

    pub fn value(self) -> f64 {
        self.0
    }
}

impl TryFrom<f64> for Weight {
    type Error = WeightError;
    fn try_from(value: f64) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<Weight> for f64 {
    fn from(w: Weight) -> f64 {
        w.0
    }
}

/// How many estimated tokens a proposal may insert or rewrite.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TokenBudget(pub u32);

pub fn weight(inputs: &WeightInputs, config: &WeightConfig) -> Result<Weight, WeightError> {
    if !inputs.age_days.is_finite() {
        return Err(WeightError::NonFiniteAge(inputs.age_days));
    }
    let f_support = (inputs.support.ratio() / 0.10).min(1.0);
    let f_spread = 0.6 * (f64::from(inputs.distinct_users) / 3.0).min(1.0)
        + 0.4 * (f64::from(inputs.distinct_days) / 5.0).min(1.0);
    let f_recency = 0.5_f64.powf(inputs.age_days.max(0.0) / 30.0);
    let f_friction =
        (mean(inputs.frictions.iter().map(|f| f.value())).unwrap_or(0.0) / 5.0).min(1.0);
    let c = config.coefficients;
    let w = c.support * f_support
        + c.severity * SEVERITY
        + c.spread * f_spread
        + c.friction * f_friction
        + c.recency * f_recency;
    Ok(Weight(w.clamp(0.0, 1.0)))
}

fn mean(values: impl Iterator<Item = f64>) -> Option<f64> {
    let (sum, n) = values.fold((0.0, 0u32), |(s, n), v| (s + v, n + 1));
    match n {
        0 => None,
        n => Some(sum / f64::from(n)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(
        support: Support,
        users: u32,
        days: u32,
        age_days: f64,
        frictions: Vec<PieceFriction>,
    ) -> WeightInputs {
        WeightInputs {
            support,
            distinct_users: users,
            distinct_days: days,
            age_days,
            frictions,
        }
    }

    fn friction(tool_errors: u32, user_interruptions: u32) -> PieceFriction {
        PieceFriction {
            tool_errors,
            user_interruptions,
        }
    }

    fn assert_weight(got: Weight, want: f64) {
        assert!((got.value() - want).abs() < 1e-5, "w = {}", got.value());
    }

    #[test]
    fn golden_low_noise_is_rejected() {
        let config = WeightConfig::default();
        let i = inputs(
            Support {
                supporting: 1,
                eligible: 200,
            },
            1,
            1,
            60.0,
            vec![],
        );
        let w = weight(&i, &config).unwrap();
        assert_weight(w, 0.196);
        assert!(w.value() < config.w_min);
    }

    #[test]
    fn golden_medium_team_skill_issue() {
        let config = WeightConfig::default();
        // Mean friction 2.5 over two pieces: 1 and 2 + 2*1.
        let i = inputs(
            Support {
                supporting: 1,
                eligible: 25,
            },
            2,
            4,
            5.0,
            vec![friction(1, 0), friction(2, 1)],
        );
        let w = weight(&i, &config).unwrap();
        assert_weight(w, 0.52809);
        assert_eq!(config.budget(w), TokenBudget(1151));
    }

    #[test]
    fn golden_high_repo_issue() {
        let config = WeightConfig::default();
        let i = inputs(
            Support {
                supporting: 3,
                eligible: 20,
            },
            4,
            10,
            1.0,
            vec![friction(6, 0)],
        );
        let w = weight(&i, &config).unwrap();
        assert_weight(w, 0.847716);
        assert_eq!(config.budget(w), TokenBudget(2342));
    }

    #[test]
    fn bad_inputs_are_errors_not_panics() {
        let config = WeightConfig::default();
        let i = inputs(
            Support {
                supporting: 5,
                eligible: 0,
            },
            1,
            1,
            f64::NAN,
            vec![],
        );
        assert!(matches!(
            weight(&i, &config),
            Err(WeightError::NonFiniteAge(_))
        ));
        assert!(Weight::new(1.5).is_err());
        assert!(serde_json::from_str::<Weight>("-0.1").is_err());
        let invalid = [
            WeightConfig {
                max_tokens: 0,
                ..WeightConfig::default()
            },
            WeightConfig {
                gamma: 0.99,
                ..WeightConfig::default()
            },
            WeightConfig {
                gamma: f64::INFINITY,
                ..WeightConfig::default()
            },
            WeightConfig {
                load_floor: 0.0,
                ..WeightConfig::default()
            },
            WeightConfig {
                load_floor: f64::NAN,
                ..WeightConfig::default()
            },
            WeightConfig {
                load_share: 0.0,
                ..WeightConfig::default()
            },
            WeightConfig {
                decay_tokens: 0,
                ..WeightConfig::default()
            },
            WeightConfig {
                w_min: 1.1,
                ..WeightConfig::default()
            },
        ];
        for bad in invalid {
            assert!(bad.validate().is_err(), "{bad:?}");
        }
        assert!(WeightConfig::default().validate().is_ok());
    }

    #[test]
    fn budget_spans_one_to_max() {
        let config = WeightConfig::default();
        assert_eq!(config.budget(Weight::new(0.0).unwrap()), TokenBudget(1));
        assert_eq!(config.budget(Weight::new(0.5).unwrap()), TokenBudget(1061));
        assert_eq!(config.budget(Weight::new(1.0).unwrap()), TokenBudget(3000));
    }

    fn runs(ran: u64, eligible: u64) -> SkillRuns {
        SkillRuns { ran, eligible }
    }

    #[test]
    fn growth_is_pressed_by_how_often_a_file_is_loaded_and_how_large_it_is() {
        let config = WeightConfig::default();
        let budget = config.budget(Weight::new(0.45).unwrap());
        assert_eq!(budget, TokenBudget(906));
        let at = |load, base| config.pressure(load).allowed_growth(budget, base, 0.0);
        let rule = |base| at(ContextLoad::Always, base);
        assert_eq!([0, 2_000, 4_000, 11_000].map(rule), [113, 29, 7, 0]);
        // p = 1/4 and p near 0.
        let common = |base| at(ContextLoad::Skill(runs(24, 90)), base);
        assert_eq!([0, 2_000, 4_000].map(common), [258, 144, 80]);
        let rare = |base| at(ContextLoad::Skill(runs(0, 1_000_000)), base);
        assert_eq!([0, 2_000, 4_000].map(rare), [452, 324, 232]);
    }

    #[test]
    fn load_taken_out_elsewhere_buys_growth_up_to_the_budget() {
        let config = WeightConfig::default();
        let budget = TokenBudget(900);
        let rare = config.pressure(ContextLoad::Skill(runs(0, 1_000_000)));
        let at = |freed| rare.allowed_growth(budget, 0, freed);
        // An always-loaded token buys about four of a rarely loaded skill.
        assert_eq!([at(0.0), at(50.0)], [449, 649]);
        assert_eq!(at(10_000.0), budget.0);
        assert_eq!(at(-10_000.0), 0);
    }

    #[test]
    fn a_reference_is_never_pressed_harder_than_its_skill_nor_a_skill_than_a_rule() {
        let config = WeightConfig::default();
        let budget = TokenBudget(1_500);
        for eligible in [0, 1, 20, 400, 100_000] {
            for ran in [0, 1, eligible / 4, eligible, eligible * 2] {
                let mut before = [u32::MAX; 3];
                for base in [0, 100, 1_500, 6_000, 40_000, u32::MAX] {
                    let now = [
                        ContextLoad::Always,
                        ContextLoad::Skill(runs(ran, eligible)),
                        ContextLoad::Reference(runs(ran, eligible)),
                    ]
                    .map(|load| config.pressure(load).allowed_growth(budget, base, 0.0));
                    assert!(
                        now[0] <= now[1] && now[1] <= now[2],
                        "{ran}/{eligible} {base}"
                    );
                    assert!(now[2] <= budget.0);
                    assert!(now.iter().zip(before).all(|(now, before)| *now <= before));
                    before = now;
                }
            }
        }
    }

    #[test]
    fn a_nested_rule_file_costs_as_the_root_one_until_the_corpus_shows_otherwise() {
        let config = WeightConfig::default();
        let price = |ran, eligible| config.price(ContextLoad::Folder(runs(ran, eligible)));
        assert_eq!(price(0, 0), config.price(ContextLoad::Always));
        assert_eq!(price(400, 400), 1.0);
        assert!(price(0, 5) > 0.7);
        assert!(price(20, 400) < 0.4);
        // Never cheaper than a skill as rarely loaded.
        assert!(price(20, 400) >= config.price(ContextLoad::Skill(runs(20, 400))));
    }

    #[test]
    fn one_run_in_a_tiny_corpus_is_not_always() {
        let config = WeightConfig::default();
        let growth = |load| {
            config
                .pressure(load)
                .allowed_growth(TokenBudget(1_000), 0, 0.0)
        };
        assert!(growth(ContextLoad::Skill(runs(1, 1))) > 2 * growth(ContextLoad::Always));
    }
}
