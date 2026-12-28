import { env, pipeline as createPipeline } from '@huggingface/transformers';

env.allowRemoteModels = true;
env.allowLocalModels = true;
env.useBrowserCache = true;

let transcriberPromise;

function resampleTo16k(samples, sampleRate) {
  const targetRate = 16000;
  const output = new Float32Array(Math.max(1, Math.round(samples.length * targetRate / sampleRate)));
  for (let i = 0; i < output.length; i++) {
    const position = i * sampleRate / targetRate;
    const left = Math.floor(position);
    const right = Math.min(samples.length - 1, left + 1);
    const fraction = position - left;
    output[i] = samples[left] * (1 - fraction) + samples[right] * fraction;
  }
  return output;
}

function getTranscriber(requestId) {
  if (!transcriberPromise) {
    transcriberPromise = createPipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', {
      device: 'wasm',
      dtype: 'q8',
      progress_callback: (progress) => {
        self.postMessage({ id: requestId, type: 'progress', progress });
      },
    }).catch((error) => {
      transcriberPromise = null;
      throw error;
    });
  }
  return transcriberPromise;
}

self.addEventListener('message', async (event) => {
  const message = event.data || {};
  if (message.type !== 'transcribe') return;

  try {
    const samples = new Float32Array(message.pcm);
    if (samples.length === 0 || !Number.isFinite(message.sampleRate) || message.sampleRate <= 0) {
      throw new Error('The audio buffer is empty or has an invalid sample rate.');
    }
    const transcriber = await getTranscriber(message.id);
    self.postMessage({ id: message.id, type: 'progress', progress: { status: 'ready' } });
    const result = await transcriber(resampleTo16k(samples, message.sampleRate), {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
    });
    self.postMessage({
      id: message.id,
      type: 'result',
      result: { text: result.text || '', chunks: result.chunks || [] },
    });
  } catch (error) {
    self.postMessage({
      id: message.id,
      type: 'error',
      error: error && error.message ? error.message : String(error),
    });
  }
});
