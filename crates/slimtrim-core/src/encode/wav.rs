//! RIFF/WAVE encoder: PCM 8/16/24/32-bit and 32-bit IEEE float.

use std::io::{Error, ErrorKind, Write};
use std::path::Path;

use crate::audio::AudioBuffer;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BitDepth {
    Pcm8,
    #[default]
    Pcm16,
    Pcm24,
    Pcm32,
    Float32,
}

impl BitDepth {
    pub fn bytes_per_sample(self) -> u16 {
        match self {
            BitDepth::Pcm8 => 1,
            BitDepth::Pcm16 => 2,
            BitDepth::Pcm24 | BitDepth::Pcm32 | BitDepth::Float32 => 4,
        }
    }

    fn format_tag_and_bits(self) -> (u16, u16) {
        match self {
            BitDepth::Pcm8 => (1, 8),
            BitDepth::Pcm16 => (1, 16),
            BitDepth::Pcm24 => (1, 24),
            BitDepth::Pcm32 => (1, 32),
            BitDepth::Float32 => (3, 32),
        }
    }
}

pub fn encode_wav(buf: &AudioBuffer, depth: BitDepth) -> std::io::Result<Vec<u8>> {
    let channels = buf.channel_count().max(1) as u16;
    let frames = buf.frames();
    let (format_tag, bits) = depth.format_tag_and_bits();
    let block_align = channels * (bits / 8);
    let byte_rate = buf.sample_rate as u32 * block_align as u32;
    let data_bytes = (frames as u64) * block_align as u64;
    if data_bytes > u32::MAX as u64 {
        return Err(Error::new(ErrorKind::InvalidInput, "WAV data chunk exceeds 4 GiB"));
    }
    let has_fact = depth == BitDepth::Float32;
    let fmt_size: u32 = 16;
    let chunk_sizes = 4 + (8 + fmt_size as u64) + if has_fact { 8 + 4 } else { 0 } + (8 + data_bytes);
    let riff_size = chunk_sizes;

    let mut out = Vec::with_capacity((riff_size + 8) as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(riff_size as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&fmt_size.to_le_bytes());
    out.extend_from_slice(&format_tag.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&buf.sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    if has_fact {
        out.extend_from_slice(b"fact");
        out.extend_from_slice(&4_u32.to_le_bytes());
        out.extend_from_slice(&(frames as u32).to_le_bytes());
    }
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());

    let nch = channels as usize;
    for i in 0..frames {
        for ch in 0..nch {
            let s = buf.channels.get(ch).and_then(|v| v.get(i)).copied().unwrap_or(0.0);
            match depth {
                BitDepth::Pcm8 => {
                    let v = ((s.clamp(-1.0, 1.0) * 127.0).round() + 128.0) as u8;
                    out.push(v);
                }
                BitDepth::Pcm16 => {
                    let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                    out.extend_from_slice(&v.to_le_bytes());
                }
                BitDepth::Pcm24 => {
                    let v = (s.clamp(-1.0, 1.0) * 8_388_607.0).round() as i32;
                    let b = v.to_le_bytes();
                    out.extend_from_slice(&b[..3]);
                }
                BitDepth::Pcm32 => {
                    let v = (s.clamp(-1.0, 1.0) * 2_147_483_647.0).round() as i32;
                    out.extend_from_slice(&v.to_le_bytes());
                }
                BitDepth::Float32 => {
                    out.extend_from_slice(&s.to_le_bytes());
                }
            }
        }
    }
    if out.len() % 2 == 1 {
        out.push(0);
    }
    Ok(out)
}

pub fn encode_wav_to_file(buf: &AudioBuffer, depth: BitDepth, path: impl AsRef<Path>) -> std::io::Result<()> {
    let bytes = encode_wav(buf, depth)?;
    let mut file = std::fs::File::create(path)?;
    file.write_all(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_header_and_pcm16() {
        let buf = AudioBuffer::new(vec![vec![0.0, 1.0, -1.0]], 44100, "x");
        let bytes = encode_wav(&buf, BitDepth::Pcm16).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize, bytes.len() - 8);
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(&bytes[12..16], b"fmt ");
        assert_eq!(u16::from_le_bytes([bytes[22], bytes[23]]), 1); // mono
        assert_eq!(u32::from_le_bytes(bytes[24..28].try_into().unwrap()), 44100);
        assert_eq!(u16::from_le_bytes([bytes[34], bytes[35]]), 16);
        assert_eq!(i16::from_le_bytes([bytes[44], bytes[45]]), 0);
        assert_eq!(i16::from_le_bytes([bytes[46], bytes[47]]), 32767);
        assert_eq!(i16::from_le_bytes([bytes[48], bytes[49]]), -32767);
    }

    #[test]
    fn float32_writes_fact_chunk() {
        let buf = AudioBuffer::new(vec![vec![0.5]], 48000, "x");
        let bytes = encode_wav(&buf, BitDepth::Float32).unwrap();
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize, bytes.len() - 8);
        assert_eq!(&bytes[36..40], b"fact");
        assert_eq!(u32::from_le_bytes(bytes[40..44].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(bytes[44..48].try_into().unwrap()), 1);
        assert_eq!(&bytes[48..52], b"data");
        assert_eq!(f32::from_le_bytes(bytes[56..60].try_into().unwrap()), 0.5);
    }
}
