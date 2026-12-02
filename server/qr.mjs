// Minimal ISO/IEC 18004 QR code encoder (byte mode, ECC level L, versions 1–10).
// Zero runtime dependencies; renders to compact terminal half-blocks or SVG.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

// Version 1–10 ECC level L: [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
const VERSIONS = [
  null,
  [26, 7, 1, 19, 0, 0, []],
  [44, 10, 1, 34, 0, 0, [6, 18]],
  [70, 15, 1, 55, 0, 0, [6, 22]],
  [100, 20, 1, 80, 0, 0, [6, 26]],
  [134, 26, 1, 108, 0, 0, [6, 30]],
  [172, 18, 2, 68, 0, 0, [6, 34]],
  [196, 20, 2, 78, 0, 0, [6, 22, 38]],
  [242, 24, 2, 97, 0, 0, [6, 24, 42]],
  [292, 30, 2, 116, 0, 0, [6, 26, 46]],
  [346, 18, 2, 68, 2, 69, [6, 28, 50]],
];

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

function pickVersion(byteLength) {
  for (let v = 1; v < VERSIONS.length; v++) {
    const [, , g1b, g1d, g2b, g2d] = VERSIONS[v];
    const dataCodewords = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const capacity = Math.floor((dataCodewords * 8 - 4 - countBits) / 8);
    if (byteLength <= capacity) return v;
  }
  throw new RangeError(`QR payload too large (${byteLength} bytes, max 271)`);
}

function encodeCodewords(bytes, version) {
  const [, ecPerBlock, g1b, g1d, g2b, g2d] = VERSIONS[version];
  const dataCount = g1b * g1d + g2b * g2d;
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  push(0b0100, 4); // Byte mode
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);

  const maxBits = dataCount * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(dataCount);
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data[i / 8] = byte;
  }
  const pad = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < dataCount; i++, p ^= 1) data[i] = pad[p];

  const blocks = [];
  const eccs = [];
  let offset = 0;
  for (let i = 0; i < g1b; i++) {
    const slice = data.subarray(offset, offset + g1d);
    blocks.push(slice);
    eccs.push(rsRemainder(slice, ecPerBlock));
    offset += g1d;
  }
  for (let i = 0; i < g2b; i++) {
    const slice = data.subarray(offset, offset + g2d);
    blocks.push(slice);
    eccs.push(rsRemainder(slice, ecPerBlock));
    offset += g2d;
  }

  const out = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of blocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of eccs) out.push(ec[i]);
  }
  return Uint8Array.from(out);
}

function formatBits(mask) {
  // ECC level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function buildFunctionMatrix(version) {
  const size = 17 + 4 * version;
  const modules = new Uint8Array(size * size);
  const fn = new Uint8Array(size * size);
  const set = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    fn[idx] = 1;
  };

  // Finder patterns + separators
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        set(r0 + dr, c0 + dc, dark);
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = VERSIONS[version][6];
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      set(8, i, false);
      set(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, false);
  for (let i = 0; i < 7; i++) set(size - 1 - i, 8, false);
  set(size - 8, 8, true);

  // Version info (versions 7+)
  if (version >= 7) {
    const info = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((info >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      set(b, a, dark);
      set(a, b, dark);
    }
  }

  return {size, modules, fn};
}

function drawFormat(modules, size, mask) {
  const bits = formatBits(mask);
  const bit = i => (bits >>> i) & 1;

  // Top-left
  for (let i = 0; i <= 5; i++) modules[8 * size + i] = bit(14 - i);
  modules[8 * size + 7] = bit(8);
  modules[8 * size + 8] = bit(7);
  modules[7 * size + 8] = bit(6);
  for (let i = 0; i <= 5; i++) modules[(5 - i) * size + 8] = bit(5 - i);

  // Split copy
  for (let i = 0; i < 7; i++) modules[(size - 1 - i) * size + 8] = bit(14 - i);
  for (let i = 0; i < 8; i++) modules[8 * size + (size - 8 + i)] = bit(7 - i);
}

function placeData(modules, fn, size, codewords) {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = right - dx;
        const idx = row * size + col;
        if (fn[idx]) continue;
        if (bitIndex < totalBits) {
          modules[idx] = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        } else {
          modules[idx] = 0;
        }
      }
    }
    upward = !upward;
  }
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  r => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(modules, size) {
  let score = 0;
  // Rule 1: adjacent modules in same color
  for (let r = 0; r < size; r++) {
    let runColor = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      const color = modules[r * size + c];
      if (color === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      const color = modules[r * size + c];
      if (color === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r * size + c];
      if (color === modules[r * size + c + 1] &&
          color === modules[(r + 1) * size + c] &&
          color === modules[(r + 1) * size + c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 3: finder-like patterns
  const matchPattern = (get, len) => {
    for (let i = 0; i <= len - 11; i++) {
      let a = true, b = true;
      for (let j = 0; j < 11; j++) {
        const v = get(i + j);
        const pa = j === 0 || j === 2 || j === 3 || j === 4 || j === 6 ? 1 : 0;
        const pb = j === 4 || j === 6 || j === 7 || j === 8 || j === 10 ? 1 : 0;
        if (v !== pa) a = false;
        if (v !== pb) b = false;
      }
      if (a) score += 40;
      if (b) score += 40;
    }
  };
  for (let r = 0; r < size; r++) matchPattern(c => modules[r * size + c], size);
  for (let c = 0; c < size; c++) matchPattern(r => modules[r * size + c], size);
  // Rule 4: balance
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i];
  const k = Math.floor(Math.abs(dark * 20 - modules.length * 10) / modules.length);
  score += k * 10;
  return score;
}

export function encodeQr(text) {
  if (typeof text !== 'string' || text.length === 0) throw new TypeError('QR text must be a non-empty string');
  const bytes = new TextEncoder().encode(text);
  const version = pickVersion(bytes.length);
  const codewords = encodeCodewords(bytes, version);
  const {size, modules: base, fn} = buildFunctionMatrix(version);
  placeData(base, fn, size, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.slice();
    const flip = MASKS[mask];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c;
        if (!fn[idx] && flip(r, c)) candidate[idx] ^= 1;
      }
    }
    drawFormat(candidate, size, mask);
    const score = penalty(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {version, size, mask: bestMask, modules: bestModules};
}

export function renderTerminalQr({size, modules}, {border = 2, invert = false} = {}) {
  const full = size + border * 2;
  const darkAt = (r, c) => {
    const mr = r - border;
    const mc = c - border;
    const bit = mr >= 0 && mr < size && mc >= 0 && mc < size ? modules[mr * size + mc] : 0;
    return invert ? bit ^ 1 : bit;
  };
  const lines = [];
  for (let r = 0; r < full; r += 2) {
    let line = '';
    for (let c = 0; c < full; c++) {
      const top = darkAt(r, c);
      const bottom = r + 1 < full ? darkAt(r + 1, c) : (invert ? 1 : 0);
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

export function renderSvgQr({size, modules}, {border = 4} = {}) {
  const full = size + border * 2;
  let path = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) path += `M${c + border},${r + border}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges">` +
    `<rect width="${full}" height="${full}" fill="#fff"/>` +
    `<path d="${path}" fill="#000"/>` +
    `</svg>`;
}
