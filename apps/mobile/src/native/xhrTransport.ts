// React Native's fetch can't stream bodies; XMLHttpRequest progress events can.
import type { StreamTransport } from '../core/jobs';

export const xhrTransport: StreamTransport = (url, headers, onText, signal) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let seen = 0;
    const flush = () => {
      const t = xhr.responseText;
      if (t.length > seen) {
        onText(t.slice(seen));
        seen = t.length;
      }
    };
    xhr.open('GET', url);
    Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.onprogress = flush;
    xhr.onload = () => {
      flush();
      resolve({ status: xhr.status, body: xhr.status >= 400 ? xhr.responseText : undefined });
    };
    xhr.onerror = () => reject(new TypeError('network error'));
    xhr.ontimeout = () => reject(new TypeError('timeout'));
    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
    xhr.send();
  });
