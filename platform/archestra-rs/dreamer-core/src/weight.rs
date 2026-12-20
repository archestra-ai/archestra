//! The weight `w(I)` of an insight and the token budget `B` it buys. The coefficients and limits
//! are hypotheses to tune by replay, so they live in `WeightConfig`, not in constants.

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
    /// `E`: the hard ceiling in estimated tokens of a file an agent loads into its context (a
    /// rule file, a skill). No edit may grow such a file past it.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub context_cap_tokens: u32,
}

impl Default for WeightConfig {
    fn default() -> Self {
        Self {
            coefficients: Coefficients::default(),
            w_min: 0.20,
            max_tokens: 1_500,
            gamma: 1.5,
            context_cap_tokens: 2_000,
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
        if self.context_cap_tokens == 0 {
            return Err(WeightError::InvalidConfig(
                "context_cap_tokens must be >= 1",
            ));
        }
        Ok(())
    }

    /// `B = max(1, round(max_tokens * w^gamma))`.
    pub fn budget(&self, w: Weight) -> TokenBudget {
        let b = f64::from(self.max_tokens) * w.0.powf(self.gamma);
        // `as` saturates; b is within [0, max_tokens] for a valid config.
        TokenBudget((b.round() as u32).max(1))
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
        assert_eq!(config.budget(w), TokenBudget(576));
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
        assert_eq!(config.budget(w), TokenBudget(1171));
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
                context_cap_tokens: 0,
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
        assert_eq!(config.budget(Weight::new(0.5).unwrap()), TokenBudget(530));
        assert_eq!(config.budget(Weight::new(1.0).unwrap()), TokenBudget(1500));
    }
}
