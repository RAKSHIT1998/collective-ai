import { useMemo } from 'react';
import { qrEncode, qrPath } from '@core/qr';

/** A QR code as an SVG, dark on white in both themes (scanners need the contrast). */
export function QrCode({ text, size = 220, label }: { text: string; size?: number; label: string }) {
  const { d, size: n } = useMemo(() => qrPath(qrEncode(text, 'M')), [text]);
  return (
    <svg className="ig-qr" width={size} height={size} viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
