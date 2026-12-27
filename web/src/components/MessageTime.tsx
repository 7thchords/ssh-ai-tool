import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { copyText } from '../copyText';
import { messageTime } from '../roundSummary';

const Clock = createContext<Date | null>(null);

// One clock for the whole conversation, including messages left open overnight.
export function MessageClock({ children }: { children: ReactNode }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const refresh = () => setNow(new Date());
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return <Clock.Provider value={now}>{children}</Clock.Provider>;
}

export function MessageTime({ at, label }: { at?: string; label: string }) {
  const now = useContext(Clock);
  if (!at) return null;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  const full = label + ' ' + date.toLocaleString('zh-CN', { hour12: false });
  return <time dateTime={at} title={full} aria-label={full}>{messageTime(date, now ?? new Date())}</time>;
}

export function CopyMessage({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  return (
    <button type="button" className="icon-btn copy-message" title={feedback || '复制消息'} aria-label="复制消息"
      onClick={async () => setFeedback(await copyText(text) ? '已复制' : '复制失败')}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
        {feedback === '已复制' ? <path d="m5 12 4 4L19 6" /> : (
          <>
            <rect x="8" y="8" width="13" height="13" rx="2.5" />
            <path d="M15.5 5V4.5A1.5 1.5 0 0 0 14 3H5a2 2 0 0 0-2 2v9a1.5 1.5 0 0 0 1.5 1.5H5" />
          </>
        )}
      </svg>
      <span role="status">{feedback}</span>
    </button>
  );
}
