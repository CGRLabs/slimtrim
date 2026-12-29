//! Sample-precise edit primitives.

use crate::audio::AudioBuffer;

/// Keep only frames `[start, end)`.
pub fn apply_trim(buf: &mut AudioBuffer, start: usize, end: usize) {
    let frames = buf.frames();
    let start = start.min(frames);
    let end = end.clamp(start, frames);
    for ch in &mut buf.channels {
        ch.truncate(end);
        ch.drain(..start);
    }
}

/// Delete frames `[start, end)` and join the remainder.
pub fn apply_cut(buf: &mut AudioBuffer, start: usize, end: usize) {
    let frames = buf.frames();
    let start = start.min(frames);
    let end = end.clamp(start, frames);
    for ch in &mut buf.channels {
        ch.drain(start..end);
    }
}

/// Nearest upward zero crossing on channel 0 within `max_distance` samples.
pub fn find_zero_crossing(buf: &AudioBuffer, index: usize, max_distance: usize) -> usize {
    let ch = match buf.channels.first() {
        Some(c) => c,
        None => return index,
    };
    let frames = ch.len();
    let index = index.min(frames);
    let lo = index.saturating_sub(max_distance);
    let hi = (index + max_distance).min(frames);
    let mut best = index;
    let mut best_dist = usize::MAX;
    for i in lo.saturating_sub(1)..hi.saturating_sub(1) {
        if ch[i] < 0.0 && ch[i + 1] >= 0.0 {
            let candidate = i + 1;
            let dist = candidate.abs_diff(index);
            if dist < best_dist {
                best = candidate;
                best_dist = dist;
            }
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_buf() -> AudioBuffer {
        AudioBuffer::new(vec![vec![0.1, 0.2, 0.3, 0.4, 0.5]], 48000, "x")
    }

    #[test]
    fn trim_and_cut() {
        let mut b = test_buf();
        apply_trim(&mut b, 1, 4);
        assert_eq!(b.channels[0], vec![0.2, 0.3, 0.4]);
        let mut b = test_buf();
        apply_cut(&mut b, 1, 3);
        assert_eq!(b.channels[0], vec![0.1, 0.4, 0.5]);
    }

    #[test]
    fn zero_crossing_finds_upward_transition() {
        let b = AudioBuffer::new(vec![vec![-0.5, -0.2, 0.1, 0.4]], 48000, "x");
        assert_eq!(find_zero_crossing(&b, 3, 8), 2);
    }
}
