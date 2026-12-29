//! Sample-accurate audio playback via cpal.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, FromSample, SizedSample, Stream, StreamConfig};
use slimtrim_core::AudioBuffer;

use crate::app::fades;

pub struct Playback {
    _stream: Stream,
    cursor: Arc<AtomicUsize>,
    total: usize,
    started: Instant,
    start_sample: usize,
    frames: usize,
    sample_rate: u32,
}

impl Playback {
    pub fn start(buf: &AudioBuffer, start: usize, end: usize, fade_in: f32, fade_out: f32) -> Result<Self, String> {
        let host = cpal::default_host();
        let device = host
            .default_output_device()
            .ok_or_else(|| "No audio output device available".to_string())?;
        let supported = device
            .default_output_config()
            .map_err(|e| format!("Audio output config error: {e}"))?;
        let sample_format = supported.sample_format();
        let config: StreamConfig = supported.into();
        let out_ch = config.channels as usize;
        let start = start.min(buf.frames());
        let end = end.clamp(start, buf.frames());
        let frames = end - start;
        if frames == 0 {
            return Err("Nothing to play".to_string());
        }
        let fade_in_samples = (fade_in / 1000.0 * buf.sample_rate as f32) as usize;
        let fade_out_samples = (fade_out / 1000.0 * buf.sample_rate as f32) as usize;
        let mut pcm = Vec::with_capacity(frames * out_ch);
        for i in 0..frames {
            let g = fades::gain_at(i, frames, fade_in_samples, fade_out_samples);
            for c in 0..out_ch {
                let s = buf
                    .channels
                    .get(c.min(buf.channel_count().saturating_sub(1)))
                    .and_then(|ch| ch.get(start + i))
                    .copied()
                    .unwrap_or(0.0);
                pcm.push((s * g).clamp(-1.0, 1.0));
            }
        }

        let total = pcm.len();
        let cursor = Arc::new(AtomicUsize::new(0));
        let c = cursor.clone();
        let err_fn = |e| eprintln!("audio stream error: {e}");
        let stream = match sample_format {
            cpal::SampleFormat::F32 => build_stream::<f32>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::I16 => build_stream::<i16>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::U16 => build_stream::<u16>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::I8 => build_stream::<i8>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::U8 => build_stream::<u8>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::I32 => build_stream::<i32>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::U32 => build_stream::<u32>(&device, &config, pcm, c, err_fn)?,
            cpal::SampleFormat::F64 => build_stream::<f64>(&device, &config, pcm, c, err_fn)?,
            other => return Err(format!("Unsupported output sample format: {other:?}")),
        };
        stream
            .play()
            .map_err(|e| format!("Audio playback error: {e}"))?;
        Ok(Self {
            _stream: stream,
            cursor,
            total,
            started: Instant::now(),
            start_sample: start,
            frames,
            sample_rate: buf.sample_rate,
        })
    }

    /// Current playhead in sample frames, or None when playback finished.
    pub fn position(&self) -> Option<usize> {
        let pos = self.cursor.load(Ordering::Relaxed);
        if pos >= self.total {
            return None;
        }
        // Prefer wall clock for smooth playhead movement between buffer fills.
        let elapsed = self.started.elapsed();
        let estimated = (elapsed.as_secs_f64() * self.sample_rate as f64) as usize;
        let estimated = estimated.min(self.frames);
        Some(self.start_sample + estimated)
    }

    pub fn is_finished(&self) -> bool {
        self.position().is_none()
    }

}

fn build_stream<T>(
    device: &Device,
    config: &StreamConfig,
    pcm: Vec<f32>,
    cursor: Arc<AtomicUsize>,
    err_fn: impl Fn(cpal::StreamError) + Send + 'static,
) -> Result<Stream, String>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    device
        .build_output_stream(
            config,
            move |out: &mut [T], _| {
                let mut written = 0;
                while written < out.len() {
                    let pos = cursor.load(Ordering::Relaxed);
                    if pos >= pcm.len() {
                        out[written..].fill(T::from_sample(0.0_f32));
                        break;
                    }
                    out[written] = T::from_sample(pcm[pos]);
                    cursor.store(pos + 1, Ordering::Relaxed);
                    written += 1;
                }
            },
            err_fn,
            None,
        )
        .map_err(|e| format!("Failed to open audio stream: {e}"))
}
