import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DEFAULT_SETTINGS, localModelReady } from '../dist/voice/config.js';
import { SherpaEngine } from '../dist/voice/engines.js';

if (!localModelReady('')) {
  console.log('SKIP: local speech model is not installed');
} else {
  const engine = new SherpaEngine();
  const settings = DEFAULT_SETTINGS;
  const start = performance.now();
  try {
    // Start a recording while the background prewarm is still in progress.
    const warming = engine.prewarm(settings);
    const first = await engine.open(settings);
    await warming;
    const cold = performance.now() - start;
    const cached = [...engine.workers][0];
    assert.ok(cached.worker.alive);
    assert.equal(engine.workers.size, 1);
    await first.accept(Buffer.alloc(16000));
    assert.equal(typeof await first.finish(), 'string');
    first.close();

    const warmStart = performance.now();
    const second = await engine.open(settings);
    const warm = performance.now() - warmStart;
    assert.equal([...engine.workers][0], cached, 'the same native recognizer was reused');
    assert.equal(engine.workers.size, 1);
    await second.accept(Buffer.alloc(3200));
    assert.equal(typeof await second.finish(), 'string');
    second.close();

    // Cancel an idle stream, then start another without loading the model again.
    const cancelled = await engine.open(settings);
    cancelled.close();
    const reopened = await engine.open(settings);
    assert.equal([...engine.workers][0], cached);
    reopened.close();

    // Concurrent recordings have independent workers; at most one stays warm.
    const a = await engine.open(settings);
    const b = await engine.open(settings);
    const independent = [...engine.workers].find((entry) => entry !== cached);
    assert.ok(independent?.worker.alive);
    a.close();
    b.close();
    await independent.worker.exited;
    assert.equal(engine.workers.size, 1);

    await engine.prewarm({ ...settings, engine: 'openai-compatible' });
    await cached.worker.exited;
    assert.equal(engine.workers.size, 0);
    await engine.prewarm(settings);
    const replacement = [...engine.workers][0];
    assert.notEqual(replacement, cached);
    await engine.dispose();
    assert.equal(engine.workers.size, 0);
    console.log(`OK: real speech model cache, isolated streams, concurrent recordings and cleanup; cold ${Math.round(cold)} ms, warm ${Math.round(warm)} ms`);
  } finally {
    await engine.dispose();
  }
}
