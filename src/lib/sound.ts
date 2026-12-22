// The sound of a warp, synthesised: something huge rushes past you, left to
// right. Only filtered noise, no tones.
const VOLUME = 0.55;
const NEAR = 1; // seconds until it is right beside you, about when the page appears

type Points = [seconds: number, value: number][];

// Created lazily on the first user gesture (browser requirement).
let audio: { ctx: AudioContext; out: AudioNode; noise: AudioBuffer } | null = null;

function setup() {
  const ctx = new AudioContext();
  const { sampleRate } = ctx;
  const out = new GainNode(ctx, { gain: VOLUME });
  out.connect(new DynamicsCompressorNode(ctx, { threshold: -14, ratio: 6 })).connect(ctx.destination);

  // a soft room around it: decaying stereo noise as reverb
  const room = ctx.createBuffer(2, sampleRate * 1.4, sampleRate);
  for (const channel of [0, 1]) {
    const d = room.getChannelData(channel);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 3;
  }
  out.connect(new ConvolverNode(ctx, { buffer: room })).connect(new GainNode(ctx, { gain: 0.25 })).connect(ctx.destination);

  const noise = ctx.createBuffer(1, sampleRate * 3, sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return { ctx, out, noise };
}

function curve(param: AudioParam, from: number, [first, ...rest]: Points) {
  param.setValueAtTime(first[1], from + first[0]);
  for (const [at, value] of rest) param.linearRampToValueAtTime(value, from + at);
}

/** Starts the approach; call the returned function on arrival to let it pass. */
export function playWarp(): () => void {
  try {
    const { ctx, out, noise } = (audio ??= setup());
    ctx.resume();
    const t = ctx.currentTime;

    const air = (type: BiquadFilterType) => {
      const source = new AudioBufferSourceNode(ctx, { buffer: noise, loop: true });
      const filter = new BiquadFilterNode(ctx, { type, Q: 0.8 });
      const gain = new GainNode(ctx, { gain: 0 });
      const pan = new StereoPannerNode(ctx);
      source.connect(filter).connect(gain).connect(pan).connect(out);
      source.start(t);
      return { source, freq: filter.frequency, gain: gain.gain, pan: pan.pan };
    };
    const rush = air('bandpass'), rumble = air('lowpass');

    // Coming closer. On a slow page every curve holds its last value until arrival.
    curve(rush.freq, t, [[0, 200], [0.9, 1100], [NEAR, 940]]);
    curve(rush.gain, t, [[0, 0], [0.5, 0.25], [NEAR, 1.1]]);
    curve(rush.pan, t, [[0, -0.8], [0.8, -0.4], [NEAR, 0.1]]);
    curve(rumble.freq, t, [[0, 90], [NEAR, 260]]);
    curve(rumble.gain, t, [[0, 0], [NEAR, 0.9]]);

    return () => {
      // Going past: starts from exactly the values above.
      const at = Math.max(ctx.currentTime, t + NEAR);
      curve(rush.freq, at, [[0, 940], [0.15, 700], [1, 160]]);
      curve(rush.gain, at, [[0, 1.1], [0.3, 0.4], [1, 0]]);
      curve(rush.pan, at, [[0, 0.1], [0.2, 0.6], [1, 0.8]]);
      curve(rumble.freq, at, [[0, 260], [1, 70]]);
      curve(rumble.gain, at, [[0, 0.9], [1, 0]]);
      rush.source.stop(at + 1);
      rumble.source.stop(at + 1);
    };
  } catch {
    return () => {}; // audio unavailable, fail silently
  }
}
