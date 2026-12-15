use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

use crate::config::{app_home_dir, AppConfig, BudgetMode, ModelPrice};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    pub timestamp: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_read_tokens: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub today_usd: f64,
    pub last_7_days_usd: f64,
    pub today_requests: u64,
    pub today_input_tokens: u64,
    pub today_output_tokens: u64,
    pub today_cache_read_tokens: u64,
    pub daily_budget_usd: Option<f64>,
    pub budget_mode: BudgetMode,
    pub budget_exceeded: bool,
}

pub fn usage_ledger_path() -> AppResult<PathBuf> {
    Ok(app_home_dir()?.join("usage.jsonl"))
}

pub fn default_price_for_model(model: &str) -> Option<ModelPrice> {
    let lower = model.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }

    if lower.contains("opus-4-8") || lower.contains("opus-4.8") {
        return Some(ModelPrice {
            input: 5.0,
            output: 25.0,
            cache_write: 6.25,
            cache_read: 0.5,
        });
    }

    if lower.contains("opus-5") || lower.contains("opus-4") || lower.contains("opus") {
        return Some(ModelPrice {
            input: 4.0,
            output: 20.0,
            cache_write: 5.0,
            cache_read: 0.2,
        });
    }

    if lower.contains("sonnet-5") || lower.contains("sonnet-4") || lower.contains("sonnet") {
        return Some(ModelPrice {
            input: 2.0,
            output: 10.0,
            cache_write: 2.5,
            cache_read: 0.1,
        });
    }

    if lower.contains("haiku-5") || lower.contains("haiku-4") || lower.contains("haiku") {
        return Some(ModelPrice {
            input: 0.1,
            output: 0.5,
            cache_write: 0.125,
            cache_read: 0.01,
        });
    }

    None
}

pub fn calculate_cost_usd(model: &str, usage: &TokenUsage, multiplier: f64) -> f64 {
    let Some(price) = default_price_for_model(model) else {
        return 0.0;
    };
    let effective_multiplier = if multiplier.is_finite() && multiplier >= 0.0 {
        multiplier
    } else {
        1.0
    };
    let base_usd = (usage.input_tokens as f64 * price.input
        + usage.output_tokens as f64 * price.output
        + usage.cache_write_tokens as f64 * price.cache_write
        + usage.cache_read_tokens as f64 * price.cache_read)
        / 1_000_000.0;
    base_usd * effective_multiplier
}

pub fn record_usage(cfg: &AppConfig, model: &str, usage: &TokenUsage) -> AppResult<UsageRecord> {
    let dir = app_home_dir()?;
    fs::create_dir_all(&dir)?;
    let path = usage_ledger_path()?;

    let record = UsageRecord {
        timestamp: Utc::now().to_rfc3339(),
        model: model.to_string(),
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_write_tokens: usage.cache_write_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cost_usd: calculate_cost_usd(model, usage, cfg.price_multiplier),
    };

    let line = serde_json::to_string(&record)?;
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{line}")?;
    Ok(record)
}

fn parse_record_utc_date(timestamp: &str) -> Option<NaiveDate> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(timestamp.trim()) {
        return Some(dt.with_timezone(&Utc).date_naive());
    }
    let date_prefix = timestamp.trim().get(..10)?;
    NaiveDate::parse_from_str(date_prefix, "%Y-%m-%d").ok()
}

pub fn summarize_records(
    records: &[UsageRecord],
    cfg: &AppConfig,
    today_utc: NaiveDate,
) -> UsageSummary {
    let window_start = today_utc - Duration::days(6);
    let mut today_usd = 0.0;
    let mut last_7_days_usd = 0.0;
    let mut today_requests = 0u64;
    let mut today_input_tokens = 0u64;
    let mut today_output_tokens = 0u64;
    let mut today_cache_read_tokens = 0u64;

    for record in records {
        let Some(record_date) = parse_record_utc_date(&record.timestamp) else {
            continue;
        };
        if record_date == today_utc {
            today_usd += record.cost_usd;
            today_requests += 1;
            today_input_tokens += record.input_tokens;
            today_output_tokens += record.output_tokens;
            today_cache_read_tokens += record.cache_read_tokens;
        }
        if record_date >= window_start && record_date <= today_utc {
            last_7_days_usd += record.cost_usd;
        }
    }

    let budget_exceeded = cfg.daily_budget_usd.is_some_and(|limit| today_usd >= limit);

    UsageSummary {
        today_usd,
        last_7_days_usd,
        today_requests,
        today_input_tokens,
        today_output_tokens,
        today_cache_read_tokens,
        daily_budget_usd: cfg.daily_budget_usd,
        budget_mode: cfg.budget_mode,
        budget_exceeded,
    }
}

pub fn get_usage_summary(cfg: &AppConfig) -> AppResult<UsageSummary> {
    let path = usage_ledger_path()?;
    let today_utc = Utc::now().date_naive();
    if !path.exists() {
        return Ok(summarize_records(&[], cfg, today_utc));
    }

    let raw = fs::read_to_string(path)?;
    let records: Vec<UsageRecord> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_str::<UsageRecord>(line).ok())
        .collect();

    Ok(summarize_records(&records, cfg, today_utc))
}

pub fn check_budget(cfg: &AppConfig) -> AppResult<UsageSummary> {
    let summary = get_usage_summary(cfg)?;
    if cfg.budget_mode == BudgetMode::Stop {
        if let Some(limit) = cfg.daily_budget_usd {
            if summary.today_usd >= limit {
                return Err(AppError::Message(format!(
                    "Daily budget of ${limit:.2} reached (spent ${:.2} today). Increase dailyBudgetUsd or switch budgetMode to warn.",
                    summary.today_usd
                )));
            }
        }
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_models_case_insensitively_by_substring() {
        let sonnet = default_price_for_model("us.anthropic.claude-sonnet-5-5").unwrap();
        assert!((sonnet.input - 2.0).abs() < f64::EPSILON);
        assert!((sonnet.output - 10.0).abs() < f64::EPSILON);
        assert!((sonnet.cache_write - 2.5).abs() < f64::EPSILON);
        assert!((sonnet.cache_read - 0.1).abs() < f64::EPSILON);

        let opus_48 = default_price_for_model("ANTHROPIC.CLAUDE-OPUS-4-8-v1").unwrap();
        assert!((opus_48.input - 5.0).abs() < f64::EPSILON);
        assert!((opus_48.output - 25.0).abs() < f64::EPSILON);
        assert!((opus_48.cache_write - 6.25).abs() < f64::EPSILON);
        assert!((opus_48.cache_read - 0.5).abs() < f64::EPSILON);

        let opus_5 = default_price_for_model("claude-opus-5-5").unwrap();
        assert!((opus_5.input - 4.0).abs() < f64::EPSILON);

        let haiku = default_price_for_model("claude-haiku-4-5-20251001").unwrap();
        assert!((haiku.input - 0.1).abs() < f64::EPSILON);
        assert!((haiku.output - 0.5).abs() < f64::EPSILON);

        assert!(default_price_for_model("gpt-4o").is_none());
    }

    #[test]
    fn calculates_cost_usd_with_multiplier() {
        let usage = TokenUsage {
            input_tokens: 500_000,
            output_tokens: 100_000,
            cache_write_tokens: 200_000,
            cache_read_tokens: 1_000_000,
        };
        // Sonnet: 0.5*2.0 + 0.1*10.0 + 0.2*2.5 + 1.0*0.1 = 1.0 + 1.0 + 0.5 + 0.1 = 2.6
        let base = calculate_cost_usd("us.anthropic.claude-sonnet-5-5", &usage, 1.0);
        assert!((base - 2.6).abs() < 1e-9);

        let scaled = calculate_cost_usd("us.anthropic.claude-sonnet-5-5", &usage, 1.5);
        assert!((scaled - 3.9).abs() < 1e-9);

        let unknown = calculate_cost_usd("unknown-model", &usage, 1.0);
        assert!((unknown - 0.0).abs() < f64::EPSILON);
    }

    #[test]
    fn summarizes_today_and_last_7_days_and_budget_status() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
        let records = vec![
            UsageRecord {
                timestamp: "2026-12-15T01:00:00Z".to_string(),
                model: "sonnet".to_string(),
                input_tokens: 1000,
                output_tokens: 200,
                cache_write_tokens: 0,
                cache_read_tokens: 500,
                cost_usd: 1.25,
            },
            UsageRecord {
                timestamp: "2026-12-15T18:30:00-05:00".to_string(), // 23:30 UTC on 2026-12-15
                model: "haiku".to_string(),
                input_tokens: 400,
                output_tokens: 100,
                cache_write_tokens: 0,
                cache_read_tokens: 250,
                cost_usd: 0.75,
            },
            UsageRecord {
                timestamp: "2026-12-09T12:00:00Z".to_string(), // 6 days ago -> included in 7-day window
                model: "opus".to_string(),
                input_tokens: 5000,
                output_tokens: 1000,
                cache_write_tokens: 0,
                cache_read_tokens: 0,
                cost_usd: 3.0,
            },
            UsageRecord {
                timestamp: "2026-12-08T12:00:00Z".to_string(), // 7 days ago -> outside 7-day window
                model: "opus".to_string(),
                input_tokens: 5000,
                output_tokens: 1000,
                cache_write_tokens: 0,
                cache_read_tokens: 0,
                cost_usd: 10.0,
            },
        ];

        let cfg = AppConfig {
            daily_budget_usd: Some(2.0),
            budget_mode: BudgetMode::Stop,
            ..AppConfig::default()
        };

        let summary = summarize_records(&records, &cfg, today);
        assert!((summary.today_usd - 2.0).abs() < 1e-9);
        assert!((summary.last_7_days_usd - 5.0).abs() < 1e-9);
        assert_eq!(summary.today_requests, 2);
        assert_eq!(summary.today_input_tokens, 1400);
        assert_eq!(summary.today_output_tokens, 300);
        assert_eq!(summary.today_cache_read_tokens, 750);
        assert_eq!(summary.daily_budget_usd, Some(2.0));
        assert_eq!(summary.budget_mode, BudgetMode::Stop);
        assert!(summary.budget_exceeded);
    }
}
