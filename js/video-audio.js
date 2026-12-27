function waitForEvent(target, eventName) {
  return new Promise((resolve, reject) => {
    const onSuccess = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      const message = target.error && target.error.message;
      reject(new Error(message || 'The browser could not decode this video.'));
    };
    const cleanup = () => {
      target.removeEventListener(eventName, onSuccess);
      target.removeEventListener('error', onError);
    };
    target.addEventListener(eventName, onSuccess, { once: true });
    target.addEventListener('error', onError, { once: true });
  });
}

export async function extractAudioFromVideo(file, onProgress = () => {}) {
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) throw new Error('This browser does not support audio extraction from video.');

  const context = new AudioContextConstructor();
  const video = document.createElement('video');
  const sourceUrl = URL.createObjectURL(file);
  let source;
  let processor;
  let silentGain;

  try {
    video.preload = 'auto';
    video.playsInline = true;
    const metadataLoaded = waitForEvent(video, 'loadedmetadata');
    video.src = sourceUrl;
    video.load();
    await metadataLoaded;

    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error('The video has no usable audio duration.');
    }
    if (typeof context.createScriptProcessor !== 'function') {
      throw new Error('This browser does not support real-time audio extraction from video.');
    }

    source = context.createMediaElementSource(video);
    processor = context.createScriptProcessor(4096, 2, 1);
    silentGain = context.createGain();
    silentGain.gain.value = 0;
    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(context.destination);

    const channelChunks = [[], []];
    let channelCount = 0;
    let frameCount = 0;
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer;
      const channels = Math.min(2, input.numberOfChannels);
      channelCount = Math.max(channelCount, channels);
      for (let channel = 0; channel < channels; channel++) {
        channelChunks[channel].push(input.getChannelData(channel).slice());
      }
      frameCount += input.length;
      onProgress(Math.min(1, video.currentTime / video.duration));
    };

    await context.resume();
    const playbackEnded = waitForEvent(video, 'ended');
    await Promise.all([video.play(), playbackEnded]);
    processor.onaudioprocess = null;

    if (frameCount === 0 || channelCount === 0) {
      throw new Error('No audio samples could be read from this video.');
    }

    const buffer = context.createBuffer(channelCount, frameCount, context.sampleRate);
    for (let channel = 0; channel < channelCount; channel++) {
      const output = buffer.getChannelData(channel);
      let offset = 0;
      for (const chunk of channelChunks[channel]) {
        output.set(chunk, offset);
        offset += chunk.length;
      }
    }
    onProgress(1);
    return { buffer, name: window.SlimTrimMediaTypes.audioFileName(file.name) };
  } finally {
    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
    }
    if (source) source.disconnect();
    if (silentGain) silentGain.disconnect();
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(sourceUrl);
    if (context.state !== 'closed') await context.close();
  }
}
