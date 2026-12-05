// Peer-to-peer directory on the app side: records signed by Go
// (network/p2p) verify here, forged ones don't, and the API client fails
// over to another coordinator when one is unreachable.
import { ApiClient, MemoryTokenStore } from '../src/core/api';
import { refreshCoordinators, pinnedNetworkKey } from '../src/core/coordinators';
import { verifyCoordinatorRecord, SignedCoordinatorRecord } from '../src/core/verify';

const PUB = 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg';
const REC: SignedCoordinatorRecord = {
  record: { peer_id: '12D3KooWtest', url: 'https://b.example', key_id: 'x', issued_at: '2023-11-14T22:13:20Z', expires_at: '2096-10-02T07:06:40Z' },
  payload: 'eyJwZWVyX2lkIjoiMTJEM0tvb1d0ZXN0IiwidXJsIjoiaHR0cHM6Ly9iLmV4YW1wbGUiLCJrZXlfaWQiOiJ4IiwiaXNzdWVkX2F0IjoiMjAyMy0xMS0xNFQyMjoxMzoyMFoiLCJleHBpcmVzX2F0IjoiMjA5Ni0xMC0wMlQwNzowNjo0MFoifQ',
  signature: '3zdZY6opDRIszAJFmvuE9ioJxyS1x-LuIkn00tX3pq_RtEZetkxpf4PRYb4JlAkxnSuYXCUPalqC3LDNXa6GAw',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('coordinator directory', () => {
  it('verifies a Go-signed record and returns the signed fields', () => {
    expect(verifyCoordinatorRecord(PUB, REC).url).toBe('https://b.example');
  });
  it('refuses forged, expired or foreign-key records', () => {
    const forged = { ...REC, payload: REC.payload.slice(0, -4) + 'AAAA' };
    expect(() => verifyCoordinatorRecord(PUB, forged)).toThrow(/signature/);
    expect(() => verifyCoordinatorRecord(PUB, REC, Date.parse('2097-01-01'))).toThrow(/expired/);
    expect(() => verifyCoordinatorRecord('B'.repeat(43), REC)).toThrow();
  });

  it('adds only verified coordinators and fails over when the current one is down', async () => {
    const calls: string[] = [];
    let aDown = false;
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.startsWith('https://a.example')) {
        if (aDown) throw new TypeError('network down');
        if (url.endsWith('/v1/network/info')) return json({ coordinator_public_key: PUB });
        if (url.endsWith('/v1/network/coordinators')) {
          const rogue = { ...REC, record: { ...REC.record, url: 'https://evil.example' }, signature: REC.signature.replace(/^./, 'A') };
          return json({ data: [REC, rogue], p2p_enabled: true });
        }
      }
      if (url.startsWith('https://b.example') && url.endsWith('/v1/network/status')) return json({ online_workers: 1 });
      return json({ error: { code: 'not_found', message: 'nope' } }, 404);
    }) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: 'https://a.example', tokens: new MemoryTokenStore(), fetchImpl });
    let pinned: string | null = null;
    const key = await pinnedNetworkKey(api, { get: async () => pinned, set: async (k) => { pinned = k; } });
    expect(await refreshCoordinators(api, key)).toEqual(['https://a.example', 'https://b.example']);
    aDown = true;
    const st = await api.networkStatus();
    expect(st.online_workers).toBe(1);
    expect(api.baseUrl).toBe('https://b.example');
    expect(calls).not.toContain('https://evil.example/v1/network/status');
  });

  it('refuses a coordinator whose network key changed after pinning', async () => {
    const fetchImpl = (async () => json({ coordinator_public_key: 'C'.repeat(43) })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: 'https://a.example', tokens: new MemoryTokenStore(), fetchImpl });
    await expect(pinnedNetworkKey(api, { get: async () => PUB, set: async () => undefined })).rejects.toThrow(/changed/);
  });
});
