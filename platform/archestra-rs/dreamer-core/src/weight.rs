//! The weight `w(I)` of an insight and the line budget `B` it buys. The coefficients and limits
//! are hypotheses to tune by replay, so they live in `WeightConfig`, not in constants.

use serde::{Deserialize, Serialize};

/// How bad a problem was. Records mined before severities existed read as `Minor`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Nit,
    #[default]
    Minor,
    Major,
    Blocker,
}

impl Severity {
    fn score(self) -> f64 {
        match self {
            Self::Nit => 0.15,
            Self::Minor => 0.40,
            Self::Major => 0.75,
            Self::Blocker => 1.00,
        }
    }
}

/// `N` supporting pieces out of `M` eligible pieces in the same repository and window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
pub struct WeightInputs {
    pub support: Support,
    pub distinct_users: u32,
    pub distinct_days: u32,
    /// Days from the newest supporting piece to the run start.
    pub age_days: f64,
    /// One per supporting piece; none means no friction.
    pub frictions: Vec<PieceFriction>,
    /// One per supporting problem; none reads as `Minor`.
    pub severities: Vec<Severity>,
}

/// The linear combination of the features.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Coefficients {
    pub support: f64,
    pub severity: f64,
    pub spread: f64,
    pub friction: f64,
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
#[serde(default)]
pub struct WeightConfig {
    pub coefficients: Coefficients,
    /// An insight below this weight gets no proposal.
    pub w_min: f64,
    /// A new skill needs at least this weight.
    pub new_skill_w_min: f64,
    pub min_lines: u32,
    pub max_lines: u32,
    pub gamma: f64,
    /// Files longer than this many lines may grow only proportionally less.
    pub target_soft_cap: u32,
    /// A rule changes at most this many lines, whatever its budget.
    pub rule_max_lines: u32,
    /// A setup fix changes at most this many lines, whatever its budget.
    pub setup_max_lines: u32,
}

impl Default for WeightConfig {
    fn default() -> Self {
        Self {
            coefficients: Coefficients::default(),
            w_min: 0.20,
            new_skill_w_min: 0.45,
            min_lines: 2,
            max_lines: 120,
            gamma: 1.5,
            target_soft_cap: 150,
            rule_max_lines: 10,
            setup_max_lines: 15,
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
        if ![self.w_min, self.new_skill_w_min]
            .iter()
            .all(|x| (0.0..=1.0).contains(x))
        {
            return Err(WeightError::InvalidConfig(
                "w_min and new_skill_w_min must be in [0, 1]",
            ));
        }
        if self.min_lines > self.max_lines {
            return Err(WeightError::InvalidConfig("min_lines > max_lines"));
        }
        if !self.gamma.is_finite() || self.gamma <= 0.0 {
            return Err(WeightError::InvalidConfig("gamma must be finite and > 0"));
        }
        if self.target_soft_cap == 0 {
            return Err(WeightError::InvalidConfig("target_soft_cap must be >= 1"));
        }
        Ok(())
    }

    /// `B = round(MIN + (MAX - MIN) * w^gamma)`.
    pub fn budget(&self, w: Weight) -> LineBudget {
        let span = f64::from(self.max_lines.saturating_sub(self.min_lines));
        let b = f64::from(self.min_lines) + span * w.0.powf(self.gamma);
        // `as` saturates; b is within [min_lines, max_lines] for a valid config.
        LineBudget(b.round() as u32)
    }
}

/// `w(I)`, always within [0, 1].
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(try_from = "f64", into = "f64")]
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

/// How many lines a proposal may change.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct LineBudget(pub u32);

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
    let f_severity =
        mean(inputs.severities.iter().map(|s| s.score())).unwrap_or(Severity::default().score());
    let c = config.coefficients;
    let w = c.support * f_support
        + c.severity * f_severity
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
        severity: Severity,
    ) -> WeightInputs {
        WeightInputs {
            support,
            distinct_users: users,
            distinct_days: days,
            age_days,
            frictions,
            severities: vec![severity],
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
    fn golden_low_noise_nit_is_rejected() {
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
            Severity::Nit,
        );
        let w = weight(&i, &config).unwrap();
        assert_weight(w, 0.1335);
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
            Severity::Major,
        );
        let w = weight(&i, &config).unwrap();
        assert_weight(w, 0.61559);
        assert_eq!(config.budget(w), LineBudget(59));
    }

    #[test]
    fn golden_high_fatal_repo_blocker() {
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
            Severity::Blocker,
        );
        let w = weight(&i, &config).unwrap();
        assert_weight(w, 0.997716);
        assert_eq!(config.budget(w), LineBudget(120));
    }

    #[test]
    fn missing_severity_reads_as_minor() {
        #[derive(Deserialize)]
        struct Problem {
            #[serde(default)]
            severity: Severity,
        }
        let legacy: Problem = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.severity, Severity::Minor);
        let tagged: Problem = serde_json::from_str(r#"{"severity":"blocker"}"#).unwrap();
        assert_eq!(tagged.severity, Severity::Blocker);

        let config = WeightConfig::default();
        let mut i = inputs(
            Support {
                supporting: 0,
                eligible: 0,
            },
            0,
            0,
            0.0,
            vec![],
            Severity::Minor,
        );
        let explicit = weight(&i, &config).unwrap();
        i.severities.clear();
        assert_eq!(weight(&i, &config).unwrap(), explicit);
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
            Severity::Nit,
        );
        assert!(matches!(
            weight(&i, &config),
            Err(WeightError::NonFiniteAge(_))
        ));
        assert!(Weight::new(1.5).is_err());
        assert!(serde_json::from_str::<Weight>("-0.1").is_err());
        let bad = WeightConfig {
            target_soft_cap: 0,
            ..WeightConfig::default()
        };
        assert!(bad.validate().is_err());
        assert!(WeightConfig::default().validate().is_ok());
    }

    #[test]
    fn budget_spans_min_to_max() {
        let config = WeightConfig::default();
        assert_eq!(config.budget(Weight::new(0.0).unwrap()), LineBudget(2));
        assert_eq!(config.budget(Weight::new(1.0).unwrap()), LineBudget(120));
    }
}
