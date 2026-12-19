// Run native model inference outside the Fastify/Electron process.
const sherpa = require('sherpa-onnx-node');
let recognizer;
let stream;

function decode() {
  while (recognizer.isReady(stream)) recognizer.decode(stream);
  return recognizer.getResult(stream).text.trim();
}

process.on('message', (message) => {
  try {
    let text = '';
    switch (message.type) {
      case 'start':
        recognizer = new sherpa.OnlineRecognizer({
          featConfig: { sampleRate: 16000, featureDim: 80 },
          modelConfig: {
            transducer: { encoder: message.model.encoder, decoder: message.model.decoder, joiner: message.model.joiner },
            tokens: message.model.tokens,
            numThreads: 2,
            provider: 'cpu',
            debug: false,
          },
          enableEndpoint: false,
        });
        stream = recognizer.createStream();
        break;
      case 'audio': {
        const pcm = Buffer.from(message.pcm);
        const samples = new Float32Array(pcm.length / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
        stream.acceptWaveform({ samples, sampleRate: 16000 });
        text = decode();
        break;
      }
      case 'finish':
        stream.acceptWaveform({ samples: new Float32Array(16000 * 1.5), sampleRate: 16000 });
        stream.inputFinished();
        text = decode();
        break;
      default:
        throw new Error('Unknown speech operation');
    }
    process.send({ text });
  } catch (error) {
    process.send({ error: error instanceof Error ? error.message : String(error) });
  }
});

process.on('disconnect', () => process.exit(0));
