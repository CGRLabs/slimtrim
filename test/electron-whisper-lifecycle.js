'use strict';

(async () => {
  const pages = await (await fetch('http://127.0.0.1:9222/json')).json();
  const page = pages.find((item) => item.type === 'page');
  if (!page) throw new Error('Electron page not found');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve) => { ws.onopen = resolve; });
  let sequence = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const listener = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      ws.removeEventListener('message', listener);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
    ws.addEventListener('message', listener);
    ws.send(JSON.stringify({ id, method, params }));
  });

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  }

  await evaluate(`(async () => {
    const addons = await window.slimtrimAddons.list();
    const transcription = addons.find((addon) => addon.id === 'transcription');
    if (!transcription || transcription.status !== 'installed') {
      await window.slimtrimAddons.install('transcription');
    }
    return transcription;
  })()`);
  const transcription = await evaluate(`(async () => {
    const pcm = new Array(16000).fill(0);
    return await window.slimtrimAddons.analyze('transcription', pcm, 16000);
  })()`);
  await evaluate(`(async () => await window.slimtrimAddons.remove('transcription'))()`);

  process.stdout.write(JSON.stringify({ transcription }, null, 2) + '\n');
  ws.close();
})().catch((error) => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
