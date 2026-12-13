import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Use Chrome's built-in protocol with disposable, separate browser contexts.
export async function withChrome(run) {
  const profile = await mkdtemp(join(tmpdir(), 'relay-browser-'));
  const binary = process.env.RELAY_TEST_CHROME || (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
  const chrome = spawn(binary, [
    '--headless', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      chrome.once('error', reject);
      chrome.once('exit', () => reject(new Error('Chrome exited before startup')));
      chrome.stderr.on('data', (chunk) => {
        const match = chunk.toString().match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+/);
        if (match) resolve(match[0]);
      });
      setTimeout(() => reject(new Error('Chrome startup timed out')), 15000).unref();
    });
    socket = new WebSocket(endpoint);
    await once(socket, 'open');
    let sequence = 0;
    const requests = new Map();
    socket.onmessage = ({ data }) => {
      const { id, result, error } = JSON.parse(data);
      const request = requests.get(id);
      if (!request) return;
      requests.delete(id);
      clearTimeout(request.timer);
      if (error) request.reject(new Error(error.message));
      else request.resolve(result);
    };
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => reject(new Error(method + ' timed out')), 15000);
      requests.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
    await run(async (url) => {
      if (new URL(url).hostname !== '127.0.0.1') throw new Error('Expected loopback');
      const { browserContextId } = await send('Target.createBrowserContext');
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const command = (method, params) => send(method, params, sessionId);
      await command('Page.navigate', { url });
      const evaluate = async (expression) => {
        const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || 'Evaluation failed');
        return reply.result.value;
      };
      const wait = async (expression) => {
        for (let attempt = 0; attempt < 150; attempt++) {
          if (await evaluate('Boolean(' + expression + ')')) return;
          await delay(60);
        }
        throw new Error('Timed out waiting for ' + expression + '\n' + await evaluate('document.body.innerText'));
      };
      const click = async (selector) => {
        const target = 'document.querySelector(' + JSON.stringify(selector) + ')';
        await wait(target + '?.getClientRects().length && !' + target + '.disabled');
        await evaluate(target + '.click()');
      };
      const fill = async (selector, value) => {
        await click(selector);
        await evaluate('document.querySelector(' + JSON.stringify(selector) + ').select()');
        await command('Input.insertText', { text: value });
      };
      const button = async (name) => {
        const target = '[...document.querySelectorAll(".modal-card button")].find(b => b.innerText.trim() === ' + JSON.stringify(name) + ')';
        await wait(target + ' && !' + target + '.disabled');
        await evaluate(target + '.click()');
      };
      return { evaluate, wait, click, fill, button, command,
        see: (value) => wait('document.body.innerText.includes(' + JSON.stringify(value) + ')'),
        resize: (width) => command('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }),
      };
    });
  } finally {
    socket?.close();
    if (chrome.pid && chrome.exitCode === null) {
      const closed = once(chrome, 'close');
      chrome.kill();
      await closed;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 6 });
  }
}
