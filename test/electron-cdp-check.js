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

  const expression = `({
    bridge: !!window.slimtrimAddons,
    href: location.href,
    buttons: Array.from(document.querySelectorAll('[data-addon]')).map((button) => ({
      id: button.dataset.addon,
      text: button.textContent,
      disabled: button.disabled
    }))
  })`;

  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  process.stdout.write(JSON.stringify(result.result.value, null, 2) + '\n');
  ws.close();
})().catch((error) => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
