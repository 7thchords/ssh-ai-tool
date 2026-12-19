/* AudioWorklet: convert microphone samples into 16-bit PCM chunks. */
class VoiceRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(Math.round(sampleRate / 4));
    this.offset = 0;
    this.capturing = true;
    this.port.onmessage = ({ data }) => {
      if (data === 'flush') {
        this.capturing = false;
        this.send();
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  send() {
    if (!this.offset) return;
    const chunk = this.samples.slice(0, this.offset);
    this.port.postMessage({ type: 'audio', buffer: chunk.buffer }, [chunk.buffer]);
    this.offset = 0;
  }

  process(inputs) {
    if (!this.capturing) return true;
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      this.samples[this.offset++] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
      if (this.offset === this.samples.length) this.send();
    }
    return true;
  }
}

registerProcessor('voice-recorder', VoiceRecorder);
