// Dual-head Hann-windowed granular pitch shifter AudioWorkletProcessor.
// Bypassed bit-for-bit when pitchRatio === 1.0 for studio-transparent playback.
class PitchShiftProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "pitchRatio",
        defaultValue: 1.0,
        minValue: 0.5,
        maxValue: 2.0,
        automationRate: "k-rate",
      },
    ];
  }

  constructor() {
    super();
    this.bufSize = 8192;
    this.bufMask = this.bufSize - 1;
    this.grainSize = 2048; // ~46ms at 44.1kHz
    this.buffers = [new Float32Array(this.bufSize), new Float32Array(this.bufSize)];
    this.writeIdx = 0;
    this.phase = 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !output || input.length === 0) return true;

    const ratio = parameters.pitchRatio[0];
    const channels = Math.min(input.length, output.length, 2);
    const blockLen = output[0].length;

    // Transparent bypass at 0 semitones
    if (Math.abs(ratio - 1.0) < 0.0005) {
      for (let ch = 0; ch < channels; ch++) {
        output[ch].set(input[ch]);
      }
      return true;
    }

    const grain = this.grainSize;
    const mask = this.bufMask;
    const phaseStep = (1.0 - ratio) / grain;

    for (let i = 0; i < blockLen; i++) {
      for (let ch = 0; ch < channels; ch++) {
        this.buffers[ch][this.writeIdx] = input[ch][i];
      }

      const p1 = this.phase;
      const p2 = (p1 + 0.5) % 1.0;

      // Hann windows 180 deg out of phase -> sum to 1.0
      const w1 = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * p1));
      const w2 = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * p2));

      const d1 = p1 * grain;
      const d2 = p2 * grain;

      const r1 = (this.writeIdx - d1 + this.bufSize) % this.bufSize;
      const r2 = (this.writeIdx - d2 + this.bufSize) % this.bufSize;

      const i1 = r1 | 0;
      const f1 = r1 - i1;
      const i1Next = (i1 + 1) & mask;

      const i2 = r2 | 0;
      const f2 = r2 - i2;
      const i2Next = (i2 + 1) & mask;

      for (let ch = 0; ch < channels; ch++) {
        const buf = this.buffers[ch];
        const s1 = buf[i1] + (buf[i1Next] - buf[i1]) * f1;
        const s2 = buf[i2] + (buf[i2Next] - buf[i2]) * f2;
        output[ch][i] = s1 * w1 + s2 * w2;
      }

      this.writeIdx = (this.writeIdx + 1) & mask;
      this.phase += phaseStep;
      if (this.phase >= 1.0) this.phase -= 1.0;
      else if (this.phase < 0.0) this.phase += 1.0;
    }

    return true;
  }
}

registerProcessor("pitch-shift-processor", PitchShiftProcessor);
