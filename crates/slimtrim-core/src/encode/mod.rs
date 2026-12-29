//! Audio encoders.

pub mod wav;
pub use wav::{BitDepth, encode_wav, encode_wav_to_file};
