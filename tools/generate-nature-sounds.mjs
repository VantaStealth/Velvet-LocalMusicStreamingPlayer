// Synthesises the Velvet Cloud nature library: 31 non-musical ambiences
// (rain, waves, wind, birds, crickets, fire, streams) as mono MP3 files with
// ID3 tags. Usage: node tools/generate-nature-sounds.mjs [outputFolder]
// Needs the `lamejs` package (npm install lamejs) resolvable from .tmp-nature.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

// lamejs ships a browser bundle; evaluate it in a sandbox so the browser
// globals it expects are present in Node.
const lameSource = readFileSync(path.resolve(".tmp-nature/node_modules/lamejs/lame.all.js"), "utf8");
const sandbox = { Int8Array, Int16Array, Int32Array, Float32Array, Float64Array, Math, Array };
vm.createContext(sandbox);
vm.runInContext(`${lameSource};lamejs();this.lamejs = lamejs;`, sandbox);
const Mp3Encoder = sandbox.lamejs.Mp3Encoder;

const SR = 32000;
const OUT = path.resolve(process.argv[2] || "music/nature");
mkdirSync(OUT, { recursive: true });

// ------------------------------------------------------------------ helpers

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function white(n, rng) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = rng() * 2 - 1;
  return out;
}

function brown(n, rng, leak = 0.02) {
  const out = new Float32Array(n);
  let b = 0;
  for (let i = 0; i < n; i++) {
    b = (b + leak * (rng() * 2 - 1)) / (1 + leak);
    out[i] = b * 6;
  }
  return out;
}

// RBJ biquad, in place.
function biquad(buf, type, freq, q = 0.707) {
  const w0 = (2 * Math.PI * Math.min(freq, SR * 0.45)) / SR;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === "lp") {
    b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  } else if (type === "hp") {
    b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  } else {
    b0 = alpha; b1 = 0; b2 = -alpha;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  }
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    buf[i] = y;
  }
  return buf;
}

function noiseLayer(n, rng, { kind = "white", lp, hp, bp, q = 0.707, gain = 1 } = {}) {
  const buf = kind === "brown" ? brown(n, rng) : white(n, rng);
  if (lp) biquad(buf, "lp", lp, q);
  if (hp) biquad(buf, "hp", hp, 0.707);
  if (bp) biquad(buf, "bp", bp, q);
  if (gain !== 1) for (let i = 0; i < n; i++) buf[i] *= gain;
  return buf;
}

// Slow random modulation from a few incommensurate sines.
function swell(n, rng, { min = 0.4, max = 1, periods = [5, 9, 14] } = {}) {
  const out = new Float32Array(n);
  const parts = periods.map((p) => ({
    w: (2 * Math.PI) / (p * SR),
    ph: rng() * Math.PI * 2,
    amp: 0.4 + rng() * 0.6
  }));
  const ampSum = parts.reduce((s, p) => s + p.amp, 0);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const p of parts) v += Math.sin(i * p.w + p.ph) * p.amp;
    const norm = 0.5 + 0.5 * (v / ampSum);
    out[i] = min + (max - min) * norm;
  }
  return out;
}

function modulate(buf, env) {
  for (let i = 0; i < buf.length; i++) buf[i] *= env[i];
  return buf;
}

function add(out, startSec, samples) {
  const at = Math.max(0, Math.round(startSec * SR));
  const end = Math.min(out.length, at + samples.length);
  for (let i = at; i < end; i++) out[i] += samples[i - at];
}

function burst(rng, { dur, kind = "white", lp, hp, bp, q = 0.707, attack = 0.02, decay = 4, amp = 1 }) {
  const n = Math.max(1, Math.round(dur * SR));
  const buf = noiseLayer(n, rng, { kind, lp, hp, bp, q, gain: amp });
  const atk = Math.max(1, Math.round(dur * attack * SR));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let env = i < atk ? i / atk : Math.exp(-(i - atk) / (SR * (dur - dur * attack) / decay));
    buf[i] *= env;
  }
  return buf;
}

// ------------------------------------------------------------ event voices

function chirpNote(rng, { f0, f1, dur, vib = 0, vibRate = 20, amp = 0.3, harmonics = 0.15, sweepCurve = 1 }) {
  const n = Math.round(dur * SR);
  const out = new Float32Array(n);
  const vibPh = rng() * Math.PI * 2;
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const f = f0 + (f1 - f0) * Math.pow(u, sweepCurve) +
      Math.sin((i / SR) * 2 * Math.PI * vibRate + vibPh) * vib;
    phase += (2 * Math.PI * f) / SR;
    const env = Math.pow(Math.sin(Math.PI * Math.min(1, u * 1.08)), 1.4) * (0.75 + 0.25 * Math.sin(u * Math.PI));
    out[i] = amp * env * (Math.sin(phase) + harmonics * Math.sin(phase * 2));
  }
  return out;
}

function birdPhrase(out, rng, start, base = 2800, style = 0) {
  const notes = 2 + Math.floor(rng() * 4);
  let t = start;
  for (let k = 0; k < notes; k++) {
    const f = base * (0.8 + rng() * 0.55);
    const dur = 0.05 + rng() * 0.11;
    const up = rng() > 0.45;
    const note = chirpNote(rng, {
      f0: up ? f : f * 1.35,
      f1: up ? f * 1.35 : f,
      dur,
      vib: style === 1 ? 180 : 60 + rng() * 120,
      vibRate: 25 + rng() * 20,
      amp: 0.22 + rng() * 0.18,
      harmonics: 0.1 + rng() * 0.25
    });
    add(out, t, note);
    t += dur + 0.02 + rng() * 0.09;
  }
}

function cricketTrain(out, rng, start, { pitch = 4300, duration = 1.6, chirpRate = 28 } = {}) {
  const total = Math.round(duration * SR);
  const startAt = Math.round(start * SR);
  for (let i = 0; i < total; i++) {
    const idx = startAt + i;
    if (idx >= out.length) break;
    const t = i / SR;
    const gate = Math.pow(Math.max(0, Math.sin(2 * Math.PI * chirpRate * t)), 6);
    const env = Math.sin(Math.PI * (i / total));
    out[idx] += 0.11 * env * gate * Math.sin(2 * Math.PI * pitch * t);
  }
}

function frogCroak(out, rng, start, { pitch = 190, dur = 0.35, pulses = 4 } = {}) {
  let t = start;
  for (let p = 0; p < pulses; p++) {
    const note = pulses > 1 && rng() > 0.75 ? 0 : 1;
    if (!note) { t += 0.09; continue; }
    const n = Math.round(0.075 * SR);
    const buf = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const u = i / n;
      const f = pitch * (1 + 0.16 * Math.sin(u * Math.PI));
      phase += (2 * Math.PI * f) / SR;
      const saw = Math.sin(phase) + 0.5 * Math.sin(phase * 2) + 0.25 * Math.sin(phase * 3);
      buf[i] = 0.14 * Math.sin(Math.PI * u) * saw;
    }
    add(out, t, buf);
    t += 0.085 + rng() * 0.03;
  }
}

function hoot(out, rng, start, { pitch = 320, dur = 0.42, amp = 0.24 } = {}) {
  const n = Math.round(dur * SR);
  const buf = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const f = pitch * (1 + 0.05 * Math.sin(2 * Math.PI * 5 * (i / SR)) - 0.06 * u);
    phase += (2 * Math.PI * f) / SR;
    const env = Math.pow(Math.sin(Math.PI * u), 0.8);
    buf[i] = amp * env * (Math.sin(phase) + 0.12 * Math.sin(phase * 2));
  }
  add(out, start, buf);
}

function gullCall(out, rng, start, base = 1900) {
  const calls = 2 + Math.floor(rng() * 3);
  let t = start;
  for (let c = 0; c < calls; c++) {
    const dur = 0.28 + rng() * 0.16;
    const n = Math.round(dur * SR);
    const buf = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const u = i / n;
      const f = base * (1.15 - 0.42 * u) * (1 + 0.05 * Math.sin(2 * Math.PI * 22 * (i / SR)));
      phase += (2 * Math.PI * f) / SR;
      const env = Math.pow(Math.sin(Math.PI * u), 0.7);
      const rough = 0.72 + 0.28 * Math.sin(2 * Math.PI * 70 * (i / SR));
      buf[i] = 0.2 * env * rough * (Math.sin(phase) + 0.45 * Math.sin(phase * 2) + 0.25 * Math.sin(phase * 3));
    }
    add(out, t, buf);
    t += dur + 0.1 + rng() * 0.14;
  }
}

function drip(out, rng, start, pitch = 1200, amp = 0.22) {
  for (let echo = 0; echo < 3; echo++) {
    const n = Math.round(0.09 * SR);
    const buf = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const u = i / n;
      const f = pitch * (1 - 0.45 * Math.pow(u, 0.6)) * (1 + 0.04 * Math.sin(u * 40));
      phase += (2 * Math.PI * f) / SR;
      const env = Math.exp(-u * 9) * Math.min(1, u * 20);
      buf[i] = amp * Math.pow(0.42, echo) * env * Math.sin(phase);
    }
    add(out, start + echo * (0.19 + echo * 0.03), buf);
  }
}

function crackle(out, rng, start, amp = 0.2, bright = 1) {
  const dur = 0.004 + rng() * 0.02;
  const b = burst(rng, {
    dur, lp: 6000 * bright, hp: 600 * bright, attack: 0.05, decay: 3, amp
  });
  add(out, start, b);
}

function thunder(out, rng, start, { amp = 0.55, dur = 5, lowness = 90 } = {}) {
  const n = Math.round(dur * SR);
  const buf = noiseLayer(n, rng, { kind: "brown", lp: lowness, gain: 2.4 });
  const atk = 0.5 * SR;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const rise = Math.min(1, i / atk);
    const env = rise * Math.pow(1 - u, 1.6) * (0.72 + 0.28 * Math.sin((i / SR) * 2 * Math.PI * (0.9 + rng() * 0.02)));
    buf[i] *= amp * env;
  }
  add(out, start, buf);
  // Sharp crack near the front for close strikes.
  const crack = burst(rng, { dur: 0.5, lp: 1400, hp: 120, attack: 0.02, decay: 3, amp: amp * 0.45 });
  add(out, start + 0.05, crack);
}

function bubble(out, rng, start, amp = 0.12) {
  const dur = 0.03 + rng() * 0.05;
  const n = Math.round(dur * SR);
  const buf = new Float32Array(n);
  let phase = 0;
  const f0 = 500 + rng() * 1200;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const f = f0 * (1 + 0.8 * u);
    phase += (2 * Math.PI * f) / SR;
    buf[i] = amp * Math.sin(Math.PI * u) * Math.sin(phase);
  }
  add(out, start, buf);
}

// ------------------------------------------------------------- building blocks

function rainBed(n, rng, { lp = 3600, hp = 350, gain = 1, drops = 12, dropPitch = 1 } = {}) {
  const out = noiseLayer(n, rng, { lp, hp, gain: gain * 0.55 });
  const phase = rng() * Math.PI * 2;
  for (let i = 0; i < n; i++) out[i] *= 0.8 + 0.2 * Math.sin((i / SR) * 0.7 + phase);
  const count = Math.round((n / SR) * drops);
  for (let d = 0; d < count; d++) {
    const t = rng() * (n / SR);
    const f = (1200 + rng() * 3200) * dropPitch;
    const dur = 0.006 + rng() * 0.014;
    const ping = new Float32Array(Math.max(1, Math.round(dur * SR)));
    let phase = 0;
    for (let i = 0; i < ping.length; i++) {
      const u = i / ping.length;
      const freq = f * (1 - 0.25 * u);
      phase += (2 * Math.PI * freq) / SR;
      ping[i] = 0.11 * Math.exp(-u * 7) * Math.sin(phase);
    }
    add(out, t, ping);
  }
  return out;
}

function waveBed(n, rng, { period = 8, lp = 1800, hiss = 0.25, gain = 1 } = {}) {
  const out = new Float32Array(n);
  const low = noiseLayer(n, rng, { kind: "brown", lp: 420, gain: 1.2 });
  const mid = noiseLayer(n, rng, { lp, hp: 200, gain: 0.75 });
  const high = noiseLayer(n, rng, { hp: 1500, lp: 6000, gain: hiss });
  const ph1 = rng() * 6.28, ph2 = rng() * 6.28;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const swellRaw = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period + ph1 + 0.5 * Math.sin(t * 0.13 + ph2));
    const wave = Math.pow(swellRaw, 2.4);
    const foam = Math.pow(Math.max(0, Math.sin((2 * Math.PI * t) / period + ph1 - 1.05)), 6);
    out[i] = gain * (low[i] * (0.25 + 0.55 * wave) + mid[i] * (0.35 + 0.65 * wave) + high[i] * foam);
  }
  return out;
}

function windBed(n, rng, { strength = 1, gust = 0.55, whistle = 0, hiss = 0.15, baseLp = 500 } = {}) {
  const out = new Float32Array(n);
  const low = noiseLayer(n, rng, { kind: "brown", lp: baseLp, gain: 1.4 });
  const mid = noiseLayer(n, rng, { bp: 420, q: 1.1, gain: 0.9 });
  const air = noiseLayer(n, rng, { hp: 1800, lp: 5200, gain: hiss });
  const env = swell(n, rng, { min: 1 - gust, max: 1, periods: [4.5, 8.5, 13] });
  const env2 = swell(n, rng, { min: 0.1, max: 1, periods: [3.2, 6.4, 11] });
  let wp = 0;
  const wInc = (2 * Math.PI * 620) / SR;
  for (let i = 0; i < n; i++) {
    const e = env[i];
    let v = low[i] * e + mid[i] * Math.pow(e, 1.6) * 0.8 + air[i] * (0.4 + 0.6 * env2[i]);
    if (whistle > 0) {
      const t = i / SR;
      const sweep = 520 + 190 * Math.sin((2 * Math.PI * t) / 9.5) + 80 * Math.sin((2 * Math.PI * t) / 3.7);
      wp += (2 * Math.PI * sweep) / SR;
      v += Math.sin(wp) * 0.06 * whistle * Math.pow(env2[i], 2.2);
    }
    out[i] = v * strength;
  }
  return out;
}

function waterBed(n, rng, { speed = 1, lp = 3200, hp = 320, gain = 1 } = {}) {
  const out = noiseLayer(n, rng, { bp: 900, q: 0.45, gain: 0.9 });
  const high = noiseLayer(n, rng, { hp: 1800, lp, gain: 0.7 });
  const env = swell(n, rng, { min: 0.55, max: 1, periods: [2.1 / speed, 3.4 / speed, 5.2 / speed] });
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const gurgle = 0.62 + 0.38 * Math.abs(Math.sin(2 * Math.PI * (5.2 * speed) * t + 1.3 * Math.sin(t * 2.1)));
    out[i] = gain * env[i] * gurgle * (out[i] + high[i]);
  }
  biquad(out, "hp", hp, 0.707);
  const events = Math.round((n / SR) * 3.5 * speed);
  for (let e = 0; e < events; e++) bubble(out, rng, rng() * (n / SR), 0.06 + rng() * 0.07);
  return out;
}

function fireBed(n, rng, { density = 14, roar = 0.6, hiss = 0.2, bright = 1 } = {}) {
  const out = noiseLayer(n, rng, { kind: "brown", lp: 260, gain: 0.7 * roar });
  const air = noiseLayer(n, rng, { hp: 900, lp: 3000, gain: hiss });
  for (let i = 0; i < n; i++) out[i] += air[i] * (0.7 + 0.3 * Math.sin(i / SR * 3.1));
  const count = Math.round((n / SR) * density);
  for (let c = 0; c < count; c++) {
    const t = rng() * (n / SR);
    const amp = 0.06 + Math.pow(rng(), 2) * 0.34;
    crackle(out, rng, t, amp, bright);
  }
  return out;
}

function birdBed(n, rng, { count = 26, base = 2600, spread = 900, style = 0 } = {}) {
  const out = new Float32Array(n);
  const seconds = n / SR;
  for (let b = 0; b < count; b++) {
    const t = rng() * (seconds - 1.2);
    birdPhrase(out, rng, t, base + (rng() - 0.5) * spread, style);
  }
  return out;
}

function cricketBed(n, rng, { count = 4, pitch = 4400, spread = 500, distance = 1 } = {}) {
  const out = new Float32Array(n);
  const seconds = n / SR;
  for (let c = 0; c < count; c++) {
    let t = rng() * 1.5;
    const ownPitch = pitch + (rng() - 0.5) * spread;
    while (t < seconds - 2) {
      const len = 0.9 + rng() * 1.8;
      cricketTrain(out, rng, t, {
        pitch: ownPitch, duration: len, chirpRate: 22 + rng() * 14
      });
      t += len + 0.15 + rng() * 0.8;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] *= distance;
  return out;
}

// ------------------------------------------------------------------ tracks

const RAIN_DRIPS = (out, rng, n, count = 40, pitch = 1) => {
  for (let i = 0; i < count; i++) {
    const dur = 0.01 + rng() * 0.02;
    const b = burst(rng, { dur, bp: 2400 * pitch, q: 1.4, attack: 0.05, decay: 4, amp: 0.05 + rng() * 0.08 });
    add(out, rng() * (n / SR), b);
  }
};

const TRACKS = [
  {
    name: "Rain-on-Window", title: "Rain on Window", dur: 52,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 2600, hp: 260, drops: 5, dropPitch: 0.9 });
      RAIN_DRIPS(out, rng, n, 55, 1.1);
      return out;
    }
  },
  {
    name: "Heavy-Rain", title: "Heavy Rain", dur: 52,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 1800, hp: 100, drops: 10, gain: 1.05 });
      const body = noiseLayer(n, rng, { lp: 2800, hp: 180, gain: 0.45 });
      for (let i = 0; i < n; i++) out[i] += body[i];
      return out;
    }
  },
  {
    name: "Light-Drizzle", title: "Light Drizzle", dur: 48,
    build(n, rng) {
      const out = noiseLayer(n, rng, { lp: 5200, hp: 1600, gain: 0.42 });
      RAIN_DRIPS(out, rng, n, 26, 1.4);
      return out;
    }
  },
  {
    name: "Thunderstorm", title: "Thunderstorm", dur: 58,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 2200, hp: 140, drops: 9 });
      thunder(out, rng, 7, { amp: 0.6, dur: 5.5, lowness: 80 });
      thunder(out, rng, 27, { amp: 0.5, dur: 4.8, lowness: 95 });
      thunder(out, rng, 43, { amp: 0.38, dur: 4.2, lowness: 110 });
      return out;
    }
  },
  {
    name: "Distant-Thunder", title: "Distant Thunder", dur: 56,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 1700, hp: 120, drops: 4, gain: 0.6 });
      thunder(out, rng, 9, { amp: 0.34, dur: 6, lowness: 70 });
      thunder(out, rng, 34, { amp: 0.28, dur: 5.5, lowness: 75 });
      return out;
    }
  },
  {
    name: "Ocean-Waves", title: "Ocean Waves", dur: 54,
    build(n, rng) {
      const out = waveBed(n, rng, { period: 8.6, lp: 1900, hiss: 0.3, gain: 1.2 });
      return out;
    }
  },
  {
    name: "Gentle-Surf", title: "Gentle Surf", dur: 50,
    build(n, rng) {
      const out = waveBed(n, rng, { period: 5.4, lp: 2400, hiss: 0.36, gain: 0.95 });
      return out;
    }
  },
  {
    name: "Beach-at-Dawn", title: "Beach at Dawn", dur: 54,
    build(n, rng) {
      const out = waveBed(n, rng, { period: 7.2, lp: 2100, hiss: 0.22, gain: 1.0 });
      add(out, 0, noiseLayer(n, rng, { lp: 2500, hp: 1500, gain: 0.08 }));
      gullCall(out, rng, 12, 1900);
      gullCall(out, rng, 30, 2100);
      gullCall(out, rng, 44, 1750);
      return out;
    }
  },
  {
    name: "Mountain-Stream", title: "Mountain Stream", dur: 48,
    build(n, rng) {
      return waterBed(n, rng, { speed: 1.4, lp: 3400, hp: 400, gain: 1.15 });
    }
  },
  {
    name: "Waterfall", title: "Waterfall", dur: 50,
    build(n, rng) {
      const out = noiseLayer(n, rng, { lp: 3000, hp: 120, gain: 0.95 });
      const low = noiseLayer(n, rng, { kind: "brown", lp: 260, gain: 1.0 });
      for (let i = 0; i < n; i++) out[i] += low[i] * (0.75 + 0.25 * Math.sin(i / SR * 1.7));
      const events = Math.round((n / SR) * 2);
      for (let e = 0; e < events; e++) bubble(out, rng, rng() * (n / SR), 0.08);
      return out;
    }
  },
  {
    name: "Forest-Brook", title: "Forest Brook", dur: 50,
    build(n, rng) {
      const out = waterBed(n, rng, { speed: 1.1, lp: 2800, hp: 300, gain: 0.95 });
      add(out, 0, birdBed(n, rng, { count: 10, base: 2900, spread: 1000 }));
      add(out, 0, windBed(n, rng, { strength: 0.16, gust: 0.4, baseLp: 380 }));
      return out;
    }
  },
  {
    name: "Rainforest", title: "Rainforest", dur: 54,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 3200, hp: 280, drops: 5, gain: 0.62 });
      add(out, 0, birdBed(n, rng, { count: 30, base: 2300, spread: 1400, style: 1 }));
      add(out, 0, cricketBed(n, rng, { count: 2, pitch: 3600, spread: 700, distance: 0.7 }));
      add(out, 0, windBed(n, rng, { strength: 0.28, gust: 0.3, baseLp: 400 }));
      return out;
    }
  },
  {
    name: "Morning-Birds", title: "Morning Birds", dur: 52,
    build(n, rng) {
      const out = birdBed(n, rng, { count: 42, base: 2800, spread: 1300, style: 1 });
      add(out, 0, windBed(n, rng, { strength: 0.22, gust: 0.3, baseLp: 420, hiss: 0.1 }));
      add(out, 0, noiseLayer(n, rng, { lp: 3600, hp: 900, gain: 0.07 }));
      return out;
    }
  },
  {
    name: "Forest-at-Dusk", title: "Forest at Dusk", dur: 52,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 0.45, gust: 0.4, baseLp: 380, hiss: 0.12 });
      add(out, 0, birdBed(n, rng, { count: 10, base: 2300, spread: 900 }));
      add(out, 0, cricketBed(n, rng, { count: 3, pitch: 4200, spread: 600, distance: 0.8 }));
      return out;
    }
  },
  {
    name: "Night-Crickets", title: "Night Crickets", dur: 50,
    build(n, rng) {
      const out = noiseLayer(n, rng, { lp: 3000, hp: 400, gain: 0.12 });
      add(out, 0, windBed(n, rng, { strength: 0.3, gust: 0.3, baseLp: 320, hiss: 0.1 }));
      add(out, 0, cricketBed(n, rng, { count: 6, pitch: 4400, spread: 800, distance: 1 }));
      return out;
    }
  },
  {
    name: "Owl-Night", title: "Owl Night", dur: 52,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 0.34, gust: 0.3, baseLp: 320, hiss: 0.1 });
      add(out, 0, cricketBed(n, rng, { count: 3, pitch: 4100, spread: 500, distance: 0.7 }));
      hoot(out, rng, 6, { pitch: 310 });
      hoot(out, rng, 6.7, { pitch: 300, dur: 0.5 });
      hoot(out, rng, 22, { pitch: 280, dur: 0.38 });
      hoot(out, rng, 22.6, { pitch: 285, dur: 0.55 });
      hoot(out, rng, 40, { pitch: 320 });
      hoot(out, rng, 40.7, { pitch: 312, dur: 0.5 });
      return out;
    }
  },
  {
    name: "Wind-in-Pines", title: "Wind in Pines", dur: 52,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 1.25, gust: 0.5, baseLp: 430, hiss: 0.22, whistle: 0.4 });
      add(out, 0, noiseLayer(n, rng, { bp: 2600, q: 0.8, gain: 0.12 }));
      return out;
    }
  },
  {
    name: "Autumn-Wind", title: "Autumn Wind", dur: 50,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 1.15, gust: 0.65, baseLp: 520, hiss: 0.28, whistle: 0.25 });
      const leaves = noiseLayer(n, rng, { bp: 3400, q: 0.9, gain: 0.3 });
      const env = swell(n, rng, { min: 0, max: 1, periods: [2.3, 3.9, 6.1] });
      for (let i = 0; i < n; i++) out[i] += leaves[i] * Math.pow(env[i], 3) * 0.5;
      return out;
    }
  },
  {
    name: "Campfire", title: "Campfire", dur: 50,
    build(n, rng) {
      const out = fireBed(n, rng, { density: 11, roar: 0.75, hiss: 0.14, bright: 0.9 });
      add(out, 0, windBed(n, rng, { strength: 0.16, gust: 0.3, baseLp: 300 }));
      return out;
    }
  },
  {
    name: "Crackling-Fire", title: "Crackling Fire", dur: 48,
    build(n, rng) {
      return fireBed(n, rng, { density: 24, roar: 0.55, hiss: 0.2, bright: 1.25 });
    }
  },
  {
    name: "Winter-Blizzard", title: "Winter Blizzard", dur: 54,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 1.4, gust: 0.6, baseLp: 480, hiss: 0.35, whistle: 0.7 });
      add(out, 0, noiseLayer(n, rng, { hp: 2600, lp: 6400, gain: 0.1 }));
      return out;
    }
  },
  {
    name: "Snowfall-Silence", title: "Snowfall Silence", dur: 48,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 0.38, gust: 0.25, baseLp: 300, hiss: 0.08, whistle: 0.1 });
      add(out, 0, noiseLayer(n, rng, { bp: 1100, q: 0.6, gain: 0.08 }));
      return out;
    }
  },
  {
    name: "Lake-Ambience", title: "Lake Ambience", dur: 50,
    build(n, rng) {
      const out = waveBed(n, rng, { period: 3.6, lp: 1400, hiss: 0.12, gain: 0.65 });
      add(out, 0, windBed(n, rng, { strength: 0.3, gust: 0.3, baseLp: 360, hiss: 0.08 }));
      for (let i = 0; i < 9; i++) {
        const t = 4 + rng() * 42;
        const f = 300 + rng() * 200;
        const n2 = Math.round(0.09 * SR);
        const b = new Float32Array(n2);
        let ph = 0;
        for (let k = 0; k < n2; k++) {
          const u = k / n2;
          ph += (2 * Math.PI * f * (1.3 - 0.5 * u)) / SR;
          b[k] = 0.16 * Math.exp(-u * 5) * Math.sin(ph);
        }
        add(out, t, b);
      }
      return out;
    }
  },
  {
    name: "Swamp-at-Night", title: "Swamp at Night", dur: 52,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 0.36, gust: 0.3, baseLp: 300, hiss: 0.08 });
      add(out, 0, cricketBed(n, rng, { count: 5, pitch: 3900, spread: 700, distance: 0.85 }));
      let t = 3 + rng() * 2;
      while (t < 48) {
        frogCroak(out, rng, t, { pitch: 150 + rng() * 90, pulses: 3 + Math.floor(rng() * 3) });
        if (rng() > 0.5) frogCroak(out, rng, t + 0.5 + rng() * 0.4, { pitch: 210 + rng() * 80, pulses: 2 + Math.floor(rng() * 2) });
        t += 2.4 + rng() * 3.8;
      }
      for (let i = 0; i < 5; i++) bubble(out, rng, 4 + rng() * 45, 0.1);
      return out;
    }
  },
  {
    name: "Seagulls-at-Harbor", title: "Seagulls at Harbor", dur: 50,
    build(n, rng) {
      const out = waveBed(n, rng, { period: 6.4, lp: 1700, hiss: 0.22, gain: 0.8 });
      add(out, 0, windBed(n, rng, { strength: 0.26, gust: 0.35, baseLp: 420 }));
      for (const t of [4, 9.5, 17, 24, 31.5, 38, 44]) {
        gullCall(out, rng, t + rng() * 2, 1700 + rng() * 500);
      }
      return out;
    }
  },
  {
    name: "Water-Cave-Drops", title: "Water Cave Drops", dur: 50,
    build(n, rng) {
      const out = noiseLayer(n, rng, { kind: "brown", lp: 200, gain: 0.5 });
      add(out, 0, noiseLayer(n, rng, { bp: 2600, q: 1.6, gain: 0.16 }));
      add(out, 0, noiseLayer(n, rng, { bp: 700, q: 1.2, gain: 0.14 }));
      for (let i = 0; i < 16; i++) {
        drip(out, rng, 1.5 + rng() * 46, 800 + rng() * 1100, 0.14 + rng() * 0.16);
      }
      return out;
    }
  },
  {
    name: "Summer-Meadow", title: "Summer Meadow", dur: 50,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 0.3, gust: 0.3, baseLp: 420, hiss: 0.12 });
      add(out, 0, birdBed(n, rng, { count: 12, base: 2900, spread: 900 }));
      add(out, 0, cricketBed(n, rng, { count: 2, pitch: 4600, spread: 400, distance: 0.55 }));
      // Bee buzz drone.
      let ph = 0;
      const tStart = 14 * SR, tEnd = 24 * SR;
      for (let i = tStart; i < tEnd && i < n; i++) {
        const u = (i - tStart) / (tEnd - tStart);
        const env = Math.sin(Math.PI * u);
        const f = 175 + 20 * Math.sin(i / SR * 2.3);
        ph += (2 * Math.PI * f) / SR;
        const buzz = 0.05 * env * (0.6 + 0.4 * Math.sin(2 * Math.PI * 42 * (i / SR)));
        out[i] += buzz * Math.tanh(4 * Math.sin(ph));
      }
      return out;
    }
  },
  {
    name: "Babbling-Creek", title: "Babbling Creek", dur: 48,
    build(n, rng) {
      const out = waterBed(n, rng, { speed: 1.25, lp: 3000, hp: 360, gain: 1.0 });
      add(out, 0, windBed(n, rng, { strength: 0.18, gust: 0.3, baseLp: 380 }));
      add(out, 0, birdBed(n, rng, { count: 12, base: 3000, spread: 1100 }));
      return out;
    }
  },
  {
    name: "High-Wind-Summit", title: "High Wind Summit", dur: 52,
    build(n, rng) {
      const out = windBed(n, rng, { strength: 1.5, gust: 0.55, baseLp: 560, hiss: 0.24, whistle: 0.9 });
      add(out, 0, noiseLayer(n, rng, { kind: "brown", lp: 140, gain: 0.7 }));
      return out;
    }
  },
  {
    name: "Gentle-Rain-on-Leaves", title: "Gentle Rain on Leaves", dur: 50,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 3400, hp: 420, drops: 4, gain: 0.8, dropPitch: 0.8 });
      // Soft leaf thuds.
      for (let i = 0; i < 90; i++) {
        const b = burst(rng, { dur: 0.02 + rng() * 0.03, bp: 520 + rng() * 500, q: 1.5, attack: 0.08, decay: 3, amp: 0.05 + rng() * 0.07 });
        add(out, rng() * (n / SR), b);
      }
      add(out, 0, windBed(n, rng, { strength: 0.14, gust: 0.3, baseLp: 320, hiss: 0.06 }));
      return out;
    }
  },
  {
    name: "Tropical-Rain", title: "Tropical Rain", dur: 54,
    build(n, rng) {
      const out = rainBed(n, rng, { lp: 2500, hp: 170, drops: 14, gain: 1.05, dropPitch: 0.7 });
      add(out, 0, noiseLayer(n, rng, { kind: "brown", lp: 300, gain: 0.45 }));
      add(out, 0, birdBed(n, rng, { count: 8, base: 2100, spread: 900, style: 1 }));
      thunder(out, rng, 30, { amp: 0.22, dur: 4.5, lowness: 75 });
      return out;
    }
  }
];

// ------------------------------------------------------------------ encoding

function id3Tag(title, artist, album) {
  const frames = [
    ["TIT2", title],
    ["TPE1", artist],
    ["TALB", album]
  ].map(([id, text]) => {
    // ID3 text frames start with the encoding byte: 1 = UTF-16 with BOM.
    const payload = Buffer.concat([Buffer.from([0x01, 0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    const frame = Buffer.alloc(10 + payload.length);
    frame.write(id, 0, "latin1");
    frame.writeUInt32BE(payload.length, 4);
    payload.copy(frame, 10);
    return frame;
  });
  const body = Buffer.concat(frames);
  const header = Buffer.alloc(10);
  header.write("ID3", 0, "latin1");
  header[3] = 3; // ID3v2.3
  header[6] = (body.length >> 21) & 0x7f;
  header[7] = (body.length >> 14) & 0x7f;
  header[8] = (body.length >> 7) & 0x7f;
  header[9] = body.length & 0x7f;
  return Buffer.concat([header, body]);
}

function encodeMp3(samples, title) {
  const encoder = new Mp3Encoder(1, SR, 64);
  const block = 1152;
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = Math.round(s * 32767);
  }
  const chunks = [id3Tag(title, "Velvet Nature", "Nature Sounds")];
  for (let i = 0; i < pcm.length; i += block) {
    const part = pcm.subarray(i, Math.min(pcm.length, i + block));
    const encoded = encoder.encodeBuffer(part);
    if (encoded.length) chunks.push(Buffer.from(encoded));
  }
  const tail = encoder.flush();
  if (tail.length) chunks.push(Buffer.from(tail));
  return Buffer.concat(chunks);
}

function finalize(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  const rms = Math.sqrt(sum / buf.length) || 1e-6;
  const scale = 0.16 / rms;
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = Math.tanh(buf[i] * scale * 0.85);
    buf[i] = v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  // Fade edges so the ambience loops without a click.
  const fade = Math.round(SR * 0.6);
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    buf[i] *= g;
    buf[buf.length - 1 - i] *= g;
  }
}

const only = process.env.ONLY;
for (const [index, track] of TRACKS.entries()) {
  if (only && track.name !== only) continue;
  const n = Math.round(track.dur * SR);
  const rng = mulberry32(0x5e7 + index * 7919);
  const buf = track.build(n, rng);
  if (buf.length !== n) throw new Error(`${track.name} length mismatch: ${buf.length} != ${n}`);
  finalize(buf);
  const mp3 = encodeMp3(buf, track.title);
  const file = path.join(OUT, `${track.name}.mp3`);
  writeFileSync(file, mp3);
  console.log(`${String(index + 1).padStart(2, "0")}/${TRACKS.length} ${track.name}.mp3 ${(mp3.length / 1024).toFixed(0)} KB`);
}
console.log(`Done. ${TRACKS.length} tracks in ${OUT}`);
