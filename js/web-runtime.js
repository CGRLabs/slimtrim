const pending = new Map();
let worker;
let nextRequestId = 0;

function rejectPendingRequests(error) {
  pending.forEach((request) => request.reject(error));
  pending.clear();
  if (worker) worker.terminate();
  worker = null;
}

function getTranscriptionWorker() {
  if (worker) return worker;

  worker = new Worker(new URL('./browser-ai-worker.js', import.meta.url), { type: 'module' });
  worker.addEventListener('message', (event) => {
    const message = event.data;
    const request = pending.get(message.id);
    if (!request) return;
    if (message.type === 'progress') {
      request.onProgress(message.progress);
      return;
    }

    pending.delete(message.id);
    if (message.type === 'result') request.resolve(message.result);
    else request.reject(new Error(message.error || 'Transcription failed.'));
  });
  worker.addEventListener('error', (event) => {
    rejectPendingRequests(new Error(event.message || 'The transcription worker failed.'));
  });
  return worker;
}

async function analyze(id, samples, sampleRate, onProgress = () => {}) {
  if (id !== 'transcription') throw new Error('Unsupported browser model: ' + id);
  if (!(samples instanceof Float32Array)) throw new Error('Transcription requires Float32 PCM samples.');

  const requestId = ++nextRequestId;
  const pcm = samples.slice();
  const result = new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject, onProgress });
  });
  getTranscriptionWorker().postMessage({
    id: requestId,
    type: 'transcribe',
    pcm: pcm.buffer,
    sampleRate,
  }, [pcm.buffer]);
  return result;
}

async function extractAudioFromVideo(file, onProgress) {
  const media = await import('./video-audio.js');
  return media.extractAudioFromVideo(file, onProgress);
}

if (!window.slimtrimAddons) {
  window.slimtrimWebRuntime = {
    analyze,
    extractAudioFromVideo,
  };
  window.dispatchEvent(new Event('slimtrim-web-runtime-ready'));
}
