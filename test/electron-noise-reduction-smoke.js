'use strict';

const path = require('node:path');

const inputPath = process.argv[2];
if (!inputPath) throw new Error('Usage: node test/electron-noise-reduction-smoke.js <audio-file>');
const cdpPort = process.env.SLIMTRIM_CDP_PORT || '9222';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  const pages = await (await fetch('http://127.0.0.1:' + cdpPort + '/json')).json();
  const page = pages.find((item) => item.type === 'page');
  if (!page) throw new Error('Electron page not found.');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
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
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  }

  async function waitFor(expression, description) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const result = await evaluate(expression);
      if (result) return result;
      await delay(250);
    }
    throw new Error('Timed out waiting for ' + description + '.');
  }

  try {
    const document = await send('DOM.getDocument', { depth: 1 });
    const input = await send('DOM.querySelector', {
      nodeId: document.root.nodeId,
      selector: '#file-input',
    });
    if (!input.nodeId) throw new Error('Audio file input not found.');
    await send('DOM.setFileInputFiles', {
      files: [path.resolve(inputPath)],
      nodeId: input.nodeId,
    });
    await evaluate(`document.getElementById('file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
    await waitFor(
      `document.getElementById('status').textContent.startsWith('loaded ')`,
      'audio file loading'
    );

    await evaluate(`document.getElementById('btn-addons').click()`);
    await waitFor(
      `document.querySelector('[data-addon="noise"]').textContent.trim() === 'Install'`,
      'noise model availability'
    );
    if (await evaluate(`document.querySelector('[data-addon="noise"]').disabled`)) {
      throw new Error('Noise model install button is disabled.');
    }
    await evaluate(`document.querySelector('[data-addon="noise"]').click()`);
    await waitFor(
      `document.querySelector('[data-addon="noise"]').textContent.trim() === 'Remove'`,
      'noise model installation'
    );
    await evaluate(`document.querySelector('#dialog-addons [data-close]').click()`);

    await evaluate(`document.getElementById('btn-noise-reduction').click()`);
    const status = await waitFor(
      `(() => { const status = document.getElementById('status').textContent; return status.includes('noise reduced') || status.includes('noise reduction failed') ? status : null; })()`,
      'noise reduction'
    );
    if (!status.includes('noise reduced')) throw new Error(status);
    if (await evaluate(`document.getElementById('btn-undo').disabled`)) {
      throw new Error('Noise reduction did not create an undo step.');
    }
    await evaluate(`document.getElementById('btn-undo').click()`);
    await waitFor(`document.getElementById('status').textContent === 'undo'`, 'noise reduction undo');

    await evaluate(`document.getElementById('btn-addons').click()`);
    await evaluate(`document.querySelector('[data-addon="noise"]').click()`);
    await waitFor(
      `document.querySelector('[data-addon="noise"]').textContent.trim() === 'Install'`,
      'noise model removal'
    );

    process.stdout.write(JSON.stringify({
      fileLoaded: true,
      noiseModelInstalled: true,
      noiseReductionStatus: status,
      undoAvailable: true,
      modelRemoved: true,
    }, null, 2) + '\n');
    await evaluate('window.close()');
  } finally {
    ws.close();
  }
})().catch((error) => {
  process.stderr.write(error.stack || error.message || String(error));
  process.stderr.write('\n');
  process.exitCode = 1;
});
