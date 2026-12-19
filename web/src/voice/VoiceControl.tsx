import type { VoiceInput } from './useVoiceInput';

export function VoiceButton({ voice, disabled, onComplete }: {
  voice: VoiceInput;
  disabled?: boolean;
  onComplete: (text: string) => void;
}) {
  const recording = voice.status === 'recording';
  const label = recording ? '结束录音' : voice.status === 'starting' ? '正在启动录音' : voice.status === 'finishing' ? '正在识别' : '语音输入';
  return (
    <button
      type="button"
      className={'voice-mic' + (recording ? ' recording' : '')}
      disabled={disabled || voice.status === 'starting' || voice.status === 'finishing'}
      aria-label={label}
      title={label}
      aria-pressed={recording}
      onClick={() => recording ? void voice.stop() : void voice.start(onComplete)}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {recording ? <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /> : (
          <>
            <rect x="9" y="3" width="6" height="12" rx="3" />
            <path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6" />
          </>
        )}
      </svg>
    </button>
  );
}

export function VoiceFeedback({ voice }: { voice: VoiceInput }) {
  if (voice.error) {
    return (
      <div className="voice-feedback error" role="alert">
        <span>{voice.error}</span>
        <button type="button" className="link-btn" onClick={voice.clearError}>关闭</button>
      </div>
    );
  }
  if (!voice.active) return null;
  const status = voice.status === 'starting' ? '正在准备麦克风和识别模型…'
    : voice.status === 'recording' ? (voice.engine === 'sherpa-onnx' ? '本地识别中 · 点击麦克风结束' : '录音中 · 结束后通过云端识别')
    : '正在完成语音识别…';
  return (
    <div className="voice-feedback" role="status">
      <span className={voice.status === 'recording' ? 'voice-status-dot recording' : 'voice-status-dot'} />
      <span>{status}</span>
      <button type="button" className="link-btn" onClick={voice.cancel}>取消录音</button>
    </div>
  );
}
