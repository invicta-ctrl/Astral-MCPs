import { randomBytes } from "node:crypto";

const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = 0;
let lastRandom = new Uint8Array(10);

function encodeTime(now: number, len = 10): string {
  let mod: number;
  let str = "";
  let t = now;
  for (let i = len; i > 0; i--) {
    mod = t % 32;
    str = ENCODING[mod] + str;
    t = Math.floor((t - mod) / 32);
  }
  return str;
}

function encodeRandom(bytes: Uint8Array): string {
  // Encode 80 bits (10 bytes) into 16 Crockford base32 characters
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let str = "";
  for (let i = 0; i < 16; i++) {
    str = ENCODING[Number(bits & 31n)] + str;
    bits >>= 5n;
  }
  return str;
}

export function generateUlid(now = Date.now()): string {
  if (now === lastTime) {
    // Monotonic increment on 80-bit random buffer
    for (let i = lastRandom.length - 1; i >= 0; i--) {
      if (lastRandom[i] < 255) {
        lastRandom[i]++;
        break;
      }
      lastRandom[i] = 0;
    }
  } else {
    lastTime = now;
    lastRandom = randomBytes(10);
  }
  return encodeTime(now, 10) + encodeRandom(lastRandom);
}

export function makeEngramId(now?: number): string {
  return `eng_${generateUlid(now)}`;
}

export function makeProposalId(now?: number): string {
  return `prop_${generateUlid(now)}`;
}

export function makeBatchId(now?: number): string {
  return `batch_${generateUlid(now)}`;
}
