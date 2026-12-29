//! Audio decoding via Symphonia 0.6 (WAV, MP3, OGG/Opus, FLAC, M4A/AAC, ...).

use std::io::{Read, Seek};
use std::path::Path;

use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions, AudioCodecParameters};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use thiserror::Error;

use crate::audio::AudioBuffer;

#[derive(Debug, Error)]
pub enum DecodeError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("media error: {0}")]
    Media(#[from] SymError),
    #[error("no audio track found")]
    NoAudioTrack,
    #[error("unsupported or empty audio stream")]
    EmptyStream,
}

/// Decode the first audio track of a file to planar f32 samples.
pub fn decode_file(path: impl AsRef<Path>) -> Result<AudioBuffer, DecodeError> {
    let path = path.as_ref();
    let file = std::fs::File::open(path)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = path.extension().and_then(|e| e.to_str()).map(str::to_owned);
    decode_source(file, name, ext.as_deref())
}

/// Decode from any seekable reader (useful for in-memory buffers and tests).
pub fn decode_source<R: Read + Seek + Send + MediaSource + 'static>(
    reader: R,
    name: impl Into<String>,
    ext_hint: Option<&str>,
) -> Result<AudioBuffer, DecodeError> {
    let mss = MediaSourceStream::new(Box::new(reader), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = ext_hint {
        hint.with_extension(ext);
    }

    let mut format: Box<dyn FormatReader> = symphonia::default::get_probe().probe(
        &hint,
        mss,
        FormatOptions::default(),
        MetadataOptions::default(),
    )?;
    let track = format.default_track(TrackType::Audio).ok_or(DecodeError::NoAudioTrack)?;
    let params: &AudioCodecParameters = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or(DecodeError::NoAudioTrack)?;
    let mut decoder: Box<dyn AudioDecoder> = symphonia::default::get_codecs()
        .make_audio_decoder(params, &AudioDecoderOptions::default())?;

    let mut channels: Vec<Vec<f32>> = Vec::new();
    let mut sample_rate = params.sample_rate.unwrap_or(44_100);
    let mut interleaved: Vec<f32> = Vec::new();

    loop {
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(SymError::IoError(ref e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SymError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(SymError::DecodeError(_)) => continue,
            Err(e) => return Err(e.into()),
        };

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymError::DecodeError(_)) | Err(SymError::ResetRequired) => continue,
            Err(e) => return Err(e.into()),
        };
        if decoded.is_empty() || decoded.is_unused() {
            continue;
        }
        let spec = decoded.spec().clone();
        let nch = spec.channels().count().max(1);
        if channels.is_empty() {
            channels = vec![Vec::new(); nch];
            sample_rate = spec.rate();
        }
        decoded.copy_to_vec_interleaved::<f32>(&mut interleaved);
        for (i, &s) in interleaved.iter().enumerate() {
            let ch = i % nch;
            if ch < channels.len() {
                channels[ch].push(s);
            }
        }
    }

    if channels.is_empty() || channels[0].is_empty() {
        return Err(DecodeError::EmptyStream);
    }

    Ok(AudioBuffer::new(channels, sample_rate, name))
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::encode::{BitDepth, encode_wav};

    #[test]
    fn wav_roundtrip_pcm16_and_float32() {
        for depth in [BitDepth::Pcm16, BitDepth::Float32] {
            let original = AudioBuffer::new(
                vec![vec![0.0, 0.25, -0.5, 0.75, -1.0], vec![-0.25, 0.5, 0.0, -0.75, 1.0]],
                48_000,
                "test.wav",
            );
            let bytes = encode_wav(&original, depth).unwrap();
            let decoded = decode_source(Cursor::new(bytes), "test.wav", Some("wav")).unwrap();
            assert_eq!(decoded.frames(), 5);
            assert_eq!(decoded.channel_count(), 2);
            assert_eq!(decoded.sample_rate, 48_000);
            for ch in 0..2 {
                for i in 0..5 {
                    assert!((decoded.channels[ch][i] - original.channels[ch][i]).abs() < 1e-4);
                }
            }
        }
    }
}
