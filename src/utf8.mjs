// 精确 UTF-8 字节类别表。
// 文法把多字节字符的首字节/续字节编进字节集合，因此半字符会自然停放在栈上，
// 而超短编码、代理区码点、超过 U+10FFFF 的首字节组合在任何字节集合中都无合法匹配。

export function emptyMask() {
  return new Uint8Array(256);
}

// ranges 为若干 [lo, hi] 闭区间。
export function mask(...ranges) {
  const m = emptyMask();
  for (const [lo, hi] of ranges) {
    for (let b = lo; b <= hi; b++) m[b] = 1;
  }
  return m;
}

export function union(...masks) {
  const out = emptyMask();
  for (const m of masks) for (let b = 0; b < 256; b++) out[b] |= m[b];
  return out;
}

export function minus(base, ...removed) {
  const out = new Uint8Array(base);
  for (const m of removed) for (let b = 0; b < 256; b++) if (m[b]) out[b] = 0;
  return out;
}

export function contains(m, b) {
  return m[b] === 1;
}

export function byteMask(...bytes) {
  const m = emptyMask();
  for (const b of bytes) m[b] = 1;
  return m;
}

// 续字节 10xxxxxx。
export const continuation = mask([0x80, 0xbf]);

// 单字节字符首字节 0xxxxxxx（ASCII）。
export const lead1 = mask([0x00, 0x7f]);

// 双字节首字节：C0/C1 是超短编码，合法范围 C2-DF。
export const lead2 = mask([0xc2, 0xdf]);

// 三字节首字节。
export const lead3 = mask([0xe0, 0xef]);
export const e0Second = mask([0xa0, 0xbf]); // E0 后第二字节不得低于 A0，否则超短
export const edSecond = mask([0x80, 0x9f]); // ED 后第二字节不得高于 9F，否则落入代理区
export const eMidSecond = mask([0x80, 0xbf]); // E1-EC、EE-EF 的普通第二字节

// 四字节首字节。
export const lead4 = mask([0xf0, 0xf4]); // F5-FF 无法形成合法码点
export const f0Second = mask([0x90, 0xbf]); // F0 后低于 90 为超短
export const f4Second = mask([0x80, 0x8f]); // F4 后高于 8F 会越过 U+10FFFF
export const fMidSecond = mask([0x80, 0xbf]); // F1-F3 的普通第二字节

const LEAD_RANGES = [
  [0xc2, 0xdf, 1],
  [0xe0, 0xef, 2],
  [0xf0, 0xf4, 3],
];

// 依据当前字节推进“未完成字符还欠几个续字节”的计数。
// 调用方只在该字节确实被某个字节帧消费时调用；非法首字节根本进不来。
export function nextPending(pending, b) {
  if (pending > 0 && b >= 0x80 && b <= 0xbf) return pending - 1;
  for (const [lo, hi, need] of LEAD_RANGES) {
    if (b >= lo && b <= hi) return need;
  }
  return 0;
}

export function isContinuation(b) {
  return b >= 0x80 && b <= 0xbf;
}
