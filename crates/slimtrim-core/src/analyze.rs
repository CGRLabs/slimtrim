//! Audio quality analysis and waveform peak/RMS pyramid.

use crate::audio::AudioBuffer;

#[derive(Clone, Copy, Debug, Default)]
pub struct Analysis {
    pub peak: f32,
    pub peak_db: f32,
    pub rms_db: f32,
    pub clipped_samples: u64,
    pub silence_percent: f32,
}

/// One pixel/column of the waveform: min/max peak and RMS core across all channels.
#[derive(Clone, Copy, Debug, Default)]
pub struct Column {
    pub min: f32,
    pub max: f32,
    pub rms: f32,
}

impl Column {
    fn merge(&mut self, other: Column) {
        self.min = self.min.min(other.min);
        self.max = self.max.max(other.max);
        self.rms = self.rms.max(other.rms);
    }
}

fn dbfs(amplitude: f32) -> f32 {
    if amplitude <= 1e-9 {
        -120.0
    } else {
        20.0 * amplitude.log10()
    }
}

pub fn analyze(buf: &AudioBuffer) -> Analysis {
    let mut peak = 0.0_f32;
    let mut sum_sq = 0.0_f64;
    let mut clipped = 0_u64;
    let mut silence_frames = 0_u64;
    let frames = buf.frames();
    if frames == 0 {
        return Analysis::default();
    }
    let silence_threshold = 10_f32.powf(-45.0 / 20.0);
    for i in 0..frames {
        let mut frame_peak = 0.0_f32;
        for ch in &buf.channels {
            let s = ch[i];
            let a = s.abs();
            frame_peak = frame_peak.max(a);
            if a >= 1.0 {
                clipped += 1;
            }
            sum_sq += s as f64 * s as f64;
        }
        peak = peak.max(frame_peak);
        if frame_peak < silence_threshold {
            silence_frames += 1;
        }
    }
    let total_samples = frames * buf.channel_count().max(1);
    let rms = (sum_sq / total_samples.max(1) as f64).sqrt() as f32;
    Analysis {
        peak,
        peak_db: dbfs(peak),
        rms_db: dbfs(rms),
        clipped_samples: clipped,
        silence_percent: (silence_frames as f32 / frames as f32) * 100.0,
    }
}

/// Multi-resolution waveform envelope, precomputed once per loaded buffer so
/// redraws at any zoom level are O(visible pixel columns).
#[derive(Clone, Debug)]
pub struct WaveformPyramid {
    pub bucket: usize,
    pub columns: Vec<Column>,
}

impl WaveformPyramid {
    pub fn build(buf: &AudioBuffer, bucket: usize) -> Self {
        let bucket = bucket.max(1);
        let frames = buf.frames();
        let n = frames.div_ceil(bucket);
        let mut columns = Vec::with_capacity(n);
        let nch = buf.channel_count().max(1);
        for b in 0..n {
            let start = b * bucket;
            let end = (start + bucket).min(frames);
            let mut min = 0.0_f32;
            let mut max = 0.0_f32;
            let mut sum_sq = 0.0_f64;
            for ch in &buf.channels {
                for &s in &ch[start..end] {
                    min = min.min(s);
                    max = max.max(s);
                    sum_sq += s as f64 * s as f64;
                }
            }
            let rms = (sum_sq / ((end - start) * nch).max(1) as f64).sqrt() as f32;
            columns.push(Column { min, max, rms });
        }
        Self { bucket, columns }
    }

    /// Aggregate `count` columns spanning sample range `[start, end)`.
    pub fn range(&self, start: usize, end: usize, count: usize) -> Vec<Column> {
        let mut out = vec![Column::default(); count];
        if count == 0 || self.columns.is_empty() {
            return out;
        }
        let start_bucket = start / self.bucket;
        let end_bucket = (end.div_ceil(self.bucket)).min(self.columns.len());
        let total_buckets = end_bucket.saturating_sub(start_bucket);
        if total_buckets == 0 {
            return out;
        }
        for x in 0..count {
            let b0 = start_bucket + (x * total_buckets) / count;
            let b1 = start_bucket + ((x + 1) * total_buckets) / count;
            let mut col = Column::default();
            for b in b0..b1.max(b0 + 1).min(end_bucket) {
                col.merge(self.columns[b]);
            }
            out[x] = col;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pyramid_matches_expected_envelope() {
        let buf = AudioBuffer::new(vec![vec![-1.0, 0.5, 0.25, 0.0]], 48000, "x");
        let p = WaveformPyramid::build(&buf, 2);
        assert_eq!(p.columns.len(), 2);
        assert_eq!(p.columns[0].min, -1.0);
        assert_eq!(p.columns[0].max, 0.5);
        assert_eq!(p.columns[1].max, 0.25);
        let cols = p.range(0, 4, 2);
        assert_eq!(cols[0].min, -1.0);
        assert_eq!(cols[1].max, 0.25);
    }
}
