//! Planar floating-point audio buffer.

#[derive(Clone, Debug)]
pub struct AudioBuffer {
    pub channels: Vec<Vec<f32>>,
    pub sample_rate: u32,
    pub name: String,
}

impl AudioBuffer {
    pub fn new(channels: Vec<Vec<f32>>, sample_rate: u32, name: impl Into<String>) -> Self {
        Self {
            channels,
            sample_rate,
            name: name.into(),
        }
    }

    /// Number of sample frames (the length of each channel).
    pub fn frames(&self) -> usize {
        self.channels.first().map_or(0, Vec::len)
    }

    pub fn channel_count(&self) -> usize {
        self.channels.len()
    }

    pub fn duration_secs(&self) -> f64 {
        self.frames() as f64 / self.sample_rate.max(1) as f64
    }

    /// Return a copy containing only frames `[start, end)`.
    pub fn slice(&self, start: usize, end: usize) -> Self {
        let start = start.min(self.frames());
        let end = end.clamp(start, self.frames());
        Self {
            channels: self
                .channels
                .iter()
                .map(|ch| ch[start..end].to_vec())
                .collect(),
            sample_rate: self.sample_rate,
            name: self.name.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slice_clamps_ranges() {
        let buf = AudioBuffer::new(vec![vec![0.1, 0.2, 0.3, 0.4]], 48000, "t.wav");
        let s = buf.slice(1, 3);
        assert_eq!(s.channels[0], vec![0.2, 0.3]);
        assert_eq!(buf.slice(2, 99).frames(), 2);
    }
}
