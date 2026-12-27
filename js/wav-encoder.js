/**
 * SlimTrim - RIFF/WAVE encoder.
 * Classic script: exposes exactly one global, encodeWAV.
 * Zero dependencies: plain typed arrays only.
 */

/**
 * Encode an AudioBuffer as a RIFF/WAVE Blob.
 * Supports PCM 8/16/24/32-bit and 32-bit IEEE float.
 * @param {AudioBuffer} buffer
 * @param {{ bitDepth?: 8|16|24|32|'float32' }} [opts]
 * @returns {Blob} audio/wav
 */
function encodeWAV(buffer, opts) {
  if (!buffer) {
    throw new Error('encodeWAV: an AudioBuffer is required.');
  }

  const options = opts || {};
  const bitDepth = options.bitDepth === undefined ? 16 : options.bitDepth;
  const isFloat = bitDepth === 'float32';
  if (!isFloat && bitDepth !== 8 && bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new Error('encodeWAV: unsupported bit depth "' + bitDepth + '".');
  }

  const channels = buffer.numberOfChannels;
  const frames = buffer.length;
  const sampleRate = buffer.sampleRate;
  const bytesPerSample = isFloat ? 4 : bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const padding = dataSize % 2;
  const factSize = isFloat ? 12 : 0; // 'fact' header (8) + payload (4)
  // RIFF payload: 'WAVE' (4) + fmt chunk (24) + fact chunk + data header (8) + data + pad.
  const riffSize = 4 + 24 + factSize + 8 + dataSize + padding;
  const bytes = new Uint8Array(8 + riffSize);
  const view = new DataView(bytes.buffer);

  const writeAscii = function (offset, text) {
    for (let i = 0; i < text.length; i++) {
      bytes[offset + i] = text.charCodeAt(i) & 0xFF;
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, riffSize, true);
  writeAscii(8, 'WAVE');

  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk payload size
  view.setUint16(20, isFloat ? 3 : 1, true); // 1 = PCM, 3 = IEEE float
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true); // bits per sample

  let offset = 36;
  if (isFloat) {
    writeAscii(offset, 'fact');
    view.setUint32(offset + 4, 4, true);
    view.setUint32(offset + 8, frames, true); // sample frames per channel
    offset += 12;
  }

  writeAscii(offset, 'data');
  view.setUint32(offset + 4, dataSize, true);
  offset += 8;

  const channelData = [];
  for (let ch = 0; ch < channels; ch++) {
    channelData.push(buffer.getChannelData(ch));
  }

  // Symmetric integer mapping: -1 -> -scale, 0 -> 0, +1 -> +scale.
  const toInt = function (value, scale) {
    if (value !== value) return 0; // NaN
    if (value <= -1) return -scale;
    if (value >= 1) return scale;
    return Math.round(value * scale);
  };

  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const sample = channelData[ch][i];
      if (isFloat) {
        view.setFloat32(offset, sample, true);
        offset += 4;
      } else if (bitDepth === 8) {
        bytes[offset] = toInt(sample, 127) + 128; // unsigned, offset binary
        offset += 1;
      } else if (bitDepth === 16) {
        view.setInt16(offset, toInt(sample, 0x7FFF), true);
        offset += 2;
      } else if (bitDepth === 24) {
        const value = toInt(sample, 0x7FFFFF);
        const unsigned = value < 0 ? value + 0x1000000 : value;
        bytes[offset] = unsigned & 0xFF;
        bytes[offset + 1] = (unsigned >> 8) & 0xFF;
        bytes[offset + 2] = (unsigned >> 16) & 0xFF;
        offset += 3;
      } else {
        view.setInt32(offset, toInt(sample, 0x7FFFFFFF), true);
        offset += 4;
      }
    }
  }

  // The pad byte after an odd-sized data chunk is already zero.
  return new Blob([bytes], { type: 'audio/wav' });
}
