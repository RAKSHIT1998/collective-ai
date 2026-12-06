import ref from './fixtures/qr-reference.json';
import { qrEncode, qrMatrix, qrPath } from '../src/core/qr';

// The fixture holds matrices made by reportlab's QR encoder for the same
// text, version, level and mask (versions 1 to 10, both levels, all masks
// were compared when the encoder was written; these are a sample).
describe('QR encoder', () => {
  test.each(ref.map((r) => [`v${r.version}-${r.ec} mask ${r.mask}`, r] as const))('matches the reference: %s', (_, r) => {
    const m = qrMatrix(new TextEncoder().encode(r.text), r.version, r.ec as 'L' | 'M', r.mask);
    expect(m.map((row) => row.map((x) => (x ? '1' : '0')).join(''))).toEqual(r.rows);
  });

  test('picks the smallest version that fits', () => {
    expect(qrEncode('hi')).toHaveLength(21);
    const link = 'https://collective.example/community/link#' + 'A'.repeat(43) + '.' + 'b'.repeat(43);
    expect(qrEncode(link, 'M')).toHaveLength(8 * 4 + 17);
    expect(() => qrEncode('x'.repeat(300))).toThrow();
    expect(qrPath(qrEncode('hi')).size).toBe(29);
  });
});
