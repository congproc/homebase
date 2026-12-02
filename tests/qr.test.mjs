import assert from 'node:assert/strict';
import test from 'node:test';
import {encodeQr, renderSvgQr, renderTerminalQr} from '../server/qr.mjs';

function moduleAt(qr, r, c) {
  return qr.modules[r * qr.size + c];
}

function assertFinder(qr, r0, c0) {
  for (let dr = 0; dr < 7; dr++) {
    for (let dc = 0; dc < 7; dc++) {
      const expected = dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4) ? 1 : 0;
      assert.equal(moduleAt(qr, r0 + dr, c0 + dc), expected, `finder (${r0},${c0}) at (${dr},${dc})`);
    }
  }
}

test('encodeQr produces valid QR dimensions, finder patterns, timing patterns and dark module across versions', () => {
  const samples = [
    ['short', 1],
    ['https://cong-home.tail7113f8.ts.net:8443', 3],
    ['https://cong-home.tail7113f8.ts.net:8443/fleet#pair=v=1&endpoint=https%3A%2F%2Fcong-chan-linux.tail7113f8.ts.net%3A8443&hostId=550e8400-e29b-41d4-a716-446655440000&name=cong-chan-linux', 8],
    ['x'.repeat(271), 10],
  ];

  for (const [text, expectedVersion] of samples) {
    const qr = encodeQr(text);
    assert.equal(qr.version, expectedVersion);
    assert.equal(qr.size, 17 + 4 * expectedVersion);
    assert.equal(qr.modules.length, qr.size * qr.size);
    assert.ok(qr.mask >= 0 && qr.mask <= 7);

    // Three finder patterns
    assertFinder(qr, 0, 0);
    assertFinder(qr, 0, qr.size - 7);
    assertFinder(qr, qr.size - 7, 0);

    // Timing patterns
    for (let i = 8; i < qr.size - 8; i++) {
      assert.equal(moduleAt(qr, 6, i), i % 2 === 0 ? 1 : 0);
      assert.equal(moduleAt(qr, i, 6), i % 2 === 0 ? 1 : 0);
    }

    // Always-dark module
    assert.equal(moduleAt(qr, qr.size - 8, 8), 1);
  }
});

test('encodeQr rejects empty and oversized payloads', () => {
  assert.throws(() => encodeQr(''), TypeError);
  assert.throws(() => encodeQr(null), TypeError);
  assert.throws(() => encodeQr('x'.repeat(272)), RangeError);
});

test('renderTerminalQr and renderSvgQr include quiet zone and valid markup', () => {
  const qr = encodeQr('https://a.tail1234.ts.net:8443');
  const term = renderTerminalQr(qr, {border: 2, invert: true});
  const lines = term.split('\n');
  const full = qr.size + 4;
  assert.equal(lines.length, Math.ceil(full / 2));
  for (const line of lines) assert.equal(line.length, full);
  // Top quiet zone row (inverted => solid blocks)
  assert.equal(lines[0], '█'.repeat(full));

  const svg = renderSvgQr(qr, {border: 4});
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.endsWith('</svg>'));
});
