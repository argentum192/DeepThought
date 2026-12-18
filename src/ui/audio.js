// Local Web Audio chime: no audio download, service, permission, or model call.
export class ReviewNotifier {
  constructor(createContext = () => new AudioContext()) {
    this.createContext = createContext;
    this.context = null;
    this.nodes = new Set();
    this.waiting = false;
  }
  async unlock() {
    this.context ||= this.createContext();
    if (this.context.state === 'suspended') await this.context.resume();
    return this.context.state === 'running';
  }
  play(alarm = false) {
    if (this.context?.state !== 'running') return false;
    this.stop();
    const ctx = this.context,
      t = ctx.currentTime;
    const notes = alarm
      ? [
          [0, 988],
          [0.28, 740],
          [0.8, 988],
          [1.08, 740],
          [1.6, 988],
          [1.88, 740],
        ]
      : [
          [0, 740],
          [0.28, 988],
        ];
    for (const [offset, frequency] of notes) {
      const osc = ctx.createOscillator(),
        gain = ctx.createGain(),
        start = t + offset;
      osc.type = 'sine';
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.18, start + 0.025);
      gain.gain.setValueAtTime(0.18, start + 0.13);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.23);
      osc.connect(gain);
      gain.connect(ctx.destination);
      this.nodes.add(osc);
      osc.onended = () => {
        this.nodes.delete(osc);
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(start);
      osc.stop(start + 0.24);
    }
    return true;
  }
  transition(state, enabled = true) {
    if (state !== 'human') {
      this.waiting = false;
      if (['paused', 'stopping', 'verifying', 'error'].includes(state)) this.stop();
      return null;
    }
    if (this.waiting) return null;
    this.waiting = true;
    return enabled ? this.play() : null;
  }
  stop() {
    for (const osc of this.nodes) {
      try {
        osc.stop();
      } catch {}
    }
    this.nodes.clear();
  }
}

export class AutoStopNotifier extends ReviewNotifier {
  transition(event, enabled = true) {
    if (event.state === 'connecting') {
      this.waiting = false;
      this.stop();
    }
    if (!event.idle || !event.autoStopped || this.waiting) return null;
    this.waiting = true;
    return enabled ? this.play(true) : null;
  }
}
