//! Headless SlimTrim CLI (Phase 1: analyze / trim / cut / export WAV).

use std::path::PathBuf;

use clap::{Parser, Subcommand};
use slimtrim_core::{analyze, decode_file, encode::BitDepth, encode_wav_to_file};

#[derive(Parser)]
#[command(name = "slimtrim-cli", about = "Local-first audio trimmer CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Print duration, sample rate, channels, peak and RMS levels as JSON
    Analyze { #[arg(long)] input: PathBuf },
    /// Keep only [start, end) in seconds
    Trim {
        #[arg(long)] input: PathBuf,
        #[arg(long)] output: PathBuf,
        #[arg(long, default_value_t = 0.0)] start: f64,
        #[arg(long)] end: f64,
    },
    /// Remove [start, end) in seconds and join
    Cut {
        #[arg(long)] input: PathBuf,
        #[arg(long)] output: PathBuf,
        #[arg(long)] start: f64,
        #[arg(long)] end: f64,
    },
    /// Export as WAV (presets planned for a later phase)
    Export {
        #[arg(long)] input: PathBuf,
        #[arg(long)] output: PathBuf,
        #[arg(long)] preset: Option<String>,
    },
}

fn main() {
    let cli = Cli::parse();
    match run(cli) {
        Ok(value) => println!("{}", serde_json::to_string_pretty(&value).unwrap()),
        Err(e) => {
            eprintln!("{}", serde_json::json!({ "ok": false, "error": e }));
            std::process::exit(1);
        }
    }
}

fn run(cli: Cli) -> Result<serde_json::Value, String> {
    match cli.command {
        Commands::Analyze { input } => {
            let buf = decode_file(&input).map_err(|e| e.to_string())?;
            let a = analyze(&buf);
            Ok(serde_json::json!({
                "input": input.to_string_lossy(),
                "duration": buf.duration_secs(),
                "sampleRate": buf.sample_rate,
                "channels": buf.channel_count(),
                "rmsDb": a.rms_db,
                "peakDb": a.peak_db,
                "clippedSamples": a.clipped_samples,
            }))
        }
        Commands::Trim { input, output, start, end } => {
            let buf = decode_file(&input).map_err(|e| e.to_string())?;
            let (s, e) = seconds_to_frames(start, end, buf.sample_rate, buf.frames())?;
            let mut doc = slimtrim_core::Document::new(buf);
            doc.trim_to(s, e);
            write_wav(doc.current(), &output)
        }
        Commands::Cut { input, output, start, end } => {
            let buf = decode_file(&input).map_err(|e| e.to_string())?;
            let (s, e) = seconds_to_frames(start, end, buf.sample_rate, buf.frames())?;
            let mut doc = slimtrim_core::Document::new(buf);
            doc.cut(s, e);
            write_wav(doc.current(), &output)
        }
        Commands::Export { input, output, preset } => {
            let buf = decode_file(&input).map_err(|e| e.to_string())?;
            if let Some(p) = &preset {
                return Err(format!("preset '{p}' is not implemented yet (planned for Phase 2)"));
            }
            write_wav(&buf, &output)
        }
    }
}

fn seconds_to_frames(start: f64, end: f64, rate: u32, frames: usize) -> Result<(usize, usize), String> {
    if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
        return Err("invalid range: require 0 <= start < end".into());
    }
    let s = (start * rate as f64).round() as usize;
    let e = ((end * rate as f64).round() as usize).min(frames);
    if e <= s {
        return Err("invalid range: end must be greater than start".into());
    }
    Ok((s, e))
}

fn write_wav(buf: &slimtrim_core::AudioBuffer, output: &PathBuf) -> Result<serde_json::Value, String> {
    encode_wav_to_file(buf, BitDepth::Pcm16, output).map_err(|e| e.to_string())?;
    let bytes = std::fs::metadata(output).map_err(|e| e.to_string())?.len();
    Ok(serde_json::json!({
        "output": output.to_string_lossy(),
        "format": "wav",
        "bytes": bytes,
    }))
}
