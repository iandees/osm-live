const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** `n` chars of [0-9a-z], uniformly random (rejection sampling, no modulo bias). */
export function randomId(n: number): string {
  let out = "";
  while (out.length < n) {
    const bytes = crypto.getRandomValues(new Uint8Array(n * 2));
    for (const b of bytes) {
      if (b < 252) out += ALPHABET[b % 36]; // 252 = 7 * 36
      if (out.length === n) break;
    }
  }
  return out;
}

export const SESSION_ID_RE = /^[0-9a-z]{16}$/;

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Equal-length hex strings compared without an early exit. */
export function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Peer colours, in join order: Sasha Trubetskoy's distinguishable set,
 * minus the very light ones that vanish on a map.
 */
export const PALETTE = [
  "#e6194b", // red
  "#3cb44b", // green
  "#4363d8", // blue
  "#f58231", // orange
  "#911eb4", // purple
  "#42d4f4", // cyan
  "#f032e6", // magenta
  "#9a6324", // brown
  "#469990", // teal
  "#800000", // maroon
  "#808000", // olive
  "#000075", // navy
  "#bfef45", // lime
  "#dcbeff", // lavender
  "#ffe119", // yellow
  "#aaffc3", // mint
];

export const colorFor = (n: number): string => PALETTE[(n - 1) % PALETTE.length];

/** Allows bursts of up to `capacity`, then `perSec` on average. */
export class TokenBucket {
  private tokens: number;
  private at: number;
  constructor(
    private capacity: number,
    private perSec: number,
    now = Date.now(),
  ) {
    this.tokens = capacity;
    this.at = now;
  }

  take(now = Date.now()): boolean {
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.at) / 1000) * this.perSec);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** A passcode as stored: salted with the session id so equal passcodes differ. */
export const hashPasscode = (sessionId: string, passcode: string) => sha256Hex(`${sessionId}:${passcode}`);
