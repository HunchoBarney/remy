/**
 * Phone audio: 8 kHz μ-law, one byte a sample. It passes between Twilio and the voice model untouched. Remy only
 * listens to its loudness, to stop talking the moment the caller does and to time how quickly it answers.
 */

const RATE = 8;
/** Loudness of each μ-law byte: its decoded size, 0 to 32124. */
const SIZE = Uint16Array.from({ length: 256 }, (_, byte) => {
  const flipped = ~byte & 0xff;
  return (((flipped & 0x0f) * 8 + 132) << ((flipped & 0x70) >> 4)) - 132;
});

function mulaw(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const size = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = Math.max(0, 31 - Math.clz32(size) - 7);
  return ~(sign | (exponent << 4) | ((size >> (exponent + 3)) & 0x0f)) & 0xff;
}

export const decode = (base64: string): Uint8Array => {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
};
export const encode = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
};
export const millis = (bytes: number) => bytes / RATE;
export const loudness = (bytes: Uint8Array): number => {
  let total = 0;
  for (const byte of bytes) total += SIZE[byte];
  return bytes.length ? total / bytes.length : 0;
};

/** Short tones, as [hertz, milliseconds] steps, so the PIN step needs no voice model. */
function tones(steps: [number, number][]): string {
  const bytes: number[] = [];
  for (const [hertz, ms] of steps) {
    const samples = ms * RATE;
    for (let i = 0; i < samples; i++) {
      const edge = Math.min(1, i / 40, (samples - i) / 40);
      bytes.push(mulaw(hertz ? Math.sin((2 * Math.PI * hertz * i) / 8000) * 6000 * edge : 0));
    }
  }
  return encode(Uint8Array.from(bytes));
}
/** Asks for the PIN: he hears it and types. */
export const PIN_TONE = tones([[0, 250], [520, 120], [0, 80], [520, 120]]);
export const RIGHT_TONE = tones([[660, 90], [880, 140]]);
export const WRONG_TONE = tones([[330, 160], [0, 60], [260, 240]]);

/** A caller's speech, told apart from the room by a floor that follows its noise. */
export class Ear {
  private floor = 120;
  private loudMs = 0;
  private quietMs = 0;
  speaking = false;
  /** When the caller last made a sound that counts as speech. */
  lastHeard = 0;

  /** Takes one frame; says whether speech just began or ended. A cough or a door is too short to count. */
  hear(bytes: Uint8Array, now: number): "began" | "ended" | undefined {
    const size = loudness(bytes);
    const ms = millis(bytes.length);
    const loud = size > Math.max(300, this.floor * 3);
    if (!loud) this.floor += (size - this.floor) * 0.05;
    else if (!this.speaking) this.floor += (size - this.floor) * 0.002;
    else this.floor += (size - this.floor) * 0.0005;
    if (loud) {
      this.loudMs += ms;
      this.quietMs = 0;
      if (this.speaking) this.lastHeard = now;
    } else {
      this.quietMs += ms;
      if (this.quietMs >= 100) this.loudMs = 0;
    }
    if (!this.speaking && this.loudMs >= 200) {
      this.speaking = true;
      this.lastHeard = now;
      return "began";
    }
    if (this.speaking && this.quietMs >= 500) {
      this.speaking = false;
      return "ended";
    }
    return undefined;
  }
}

/** How far ahead of the caller's ear audio may sit at Twilio: enough to ride out network wobble, little enough to stop quickly. */
const AHEAD_MS = 240;
/** Audio still to play above which a caller who talks over Remy cuts it off at once. */
const CUT_MS = 160;

/**
 * Remy's voice on its way to the caller. The voice model may send faster than real time, so what Twilio hasn't been
 * given yet waits here, where talking over Remy can throw it away.
 */
export class Playout {
  private readonly waiting: string[] = [];
  private waitingMs = 0;
  private playedUntil = 0;
  private audibleUntil = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private droppingUntil = 0;
  private readonly send: (audio: string) => void;
  private readonly clear: () => void;
  private readonly now: () => number;
  constructor(send: (audio: string) => void, clear: () => void, now: () => number = Date.now) {
    this.send = send;
    this.clear = clear;
    this.now = now;
  }

  /** Queues audio; true when it holds sound rather than silence. */
  play(audio: string): boolean {
    const now = this.now();
    if (now < this.droppingUntil) return false;
    const audible = loudness(decode(audio)) > 200;
    this.waiting.push(audio);
    this.waitingMs += millis(decode(audio).length);
    if (audible) this.audibleUntil = Math.max(now, this.playedUntil) + this.waitingMs;
    this.pump();
    return audible;
  }

  private pump(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.now();
    while (this.waiting.length) {
      const ahead = this.playedUntil - now;
      if (ahead >= AHEAD_MS) {
        this.timer = setTimeout(() => this.pump(), Math.max(ahead - AHEAD_MS / 2, 10));
        return;
      }
      const next = this.waiting.shift()!;
      const ms = millis(decode(next).length);
      this.waitingMs -= ms;
      this.playedUntil = Math.max(now, this.playedUntil) + ms;
      this.send(next);
    }
  }

  /** How long the caller will still hear Remy if nothing more arrives. */
  get left(): number {
    return Math.max(0, this.playedUntil - this.now()) + this.waitingMs;
  }

  get audible(): boolean {
    return this.audibleUntil > this.now();
  }

  /** The caller began to talk: drops what they haven't heard, and the rest of that burst. A few frames are left to finish by themselves. */
  interrupt(): void {
    if (this.left <= CUT_MS) return;
    this.drop();
    this.droppingUntil = this.now() + 300;
  }

  drop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.waiting.length = 0;
    this.waitingMs = 0;
    this.playedUntil = this.audibleUntil = this.now();
    this.clear();
  }

  close(): void {
    clearTimeout(this.timer);
    this.waiting.length = 0;
    this.waitingMs = 0;
  }
}
