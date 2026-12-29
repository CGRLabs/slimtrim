//! Pure-Rust core for SlimTrim: decoding, op-based editing, analysis, and encoding.
//! No GUI or platform dependencies.

pub mod analyze;
pub mod audio;
pub mod decode;
pub mod edit;
pub mod encode;
pub mod history;

pub use analyze::{Analysis, WaveformPyramid, analyze};
pub use audio::AudioBuffer;
pub use decode::decode_file;
pub use encode::{BitDepth, encode_wav, encode_wav_to_file};
pub use history::{Document, EditOp};
