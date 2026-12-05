// fetch-based streaming transport (Node 18+, web). React Native uses xhrTransport.
import type { StreamTransport } from './jobs';

export const fetchTransport: StreamTransport = async (url, headers, onText, signal) => {
  const res = await fetch(url, { headers, signal });
  if (!res.ok || !res.body) return { status: res.status, body: await res.text() };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onText(dec.decode(value, { stream: true }));
  }
  return { status: res.status };
};
