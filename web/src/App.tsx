import { useEffect, useState } from 'react';
import ChatPage from './pages/ChatPage';
import CredentialsPage from './pages/CredentialsPage';
import IssuesPage from './pages/IssuesPage';
import MachinesPage from './pages/MachinesPage';
import RecordsPage from './pages/RecordsPage';
import SettingsPage from './pages/SettingsPage';
import VoiceSettingsPage from './pages/VoiceSettingsPage';

type View = 'chat' | 'machines' | 'credentials' | 'settings' | 'voice' | 'issues' | 'records';
type Theme = 'dark' | 'light';

const NAV: Array<{ id: View; label: string; icon: string }> = [
  { id: 'chat', label: '对话', icon: '◈' },
  { id: 'machines', label: '机器', icon: '▤' },
  { id: 'credentials', label: '凭据', icon: '⚿' },
  { id: 'settings', label: '模型设置', icon: '⚙' },
  { id: 'issues', label: '问题汇总', icon: '▦' },
  { id: 'records', label: '对话记录', icon: '☰' },
  { id: 'voice', label: '语音设置', icon: '♬' },
];

export default function App() {
  const [view, setView] = useState<View>(() => (localStorage.getItem('ssh-ai-view') as View) || 'chat');
  const [theme, setTheme] = useState<Theme>(() =>
    localStorage.getItem('ssh-ai-theme') === 'light' ? 'light' : 'dark',
  );
  const [issueFocusId, setIssueFocusId] = useState<string | null>(null);
  const [recordsFocus, setRecordsFocus] = useState<{ issueId: string } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('ssh-ai-theme', theme);
  }, [theme]);

  const navigate = (next: View) => {
    localStorage.setItem('ssh-ai-view', next);
    setView(next);
    if (next !== 'issues') setIssueFocusId(null);
    if (next !== 'records') setRecordsFocus(null);
  };

  const openIssue = (issueId: string) => {
    localStorage.setItem('ssh-ai-view', 'issues');
    setIssueFocusId(issueId);
    setView('issues');
  };

  const openRecord = (issueId: string) => {
    localStorage.setItem('ssh-ai-view', 'records');
    setRecordsFocus({ issueId });
    setView('records');
  };

  const backFromRecord = () => {
    const issueId = recordsFocus?.issueId ?? null;
    setRecordsFocus(null);
    setIssueFocusId(issueId);
    localStorage.setItem('ssh-ai-view', 'issues');
    setView('issues');
  };

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">›_</span>
          <div>
            <div className="brand-name">SSH AI</div>
            <div className="brand-sub">受控运维助手</div>
          </div>
        </div>

        <nav className="nav">
          {NAV.map((item) => (
            <button
              key={item.id}
              className={`nav-item ${view === item.id ? 'active' : ''}`}
              onClick={() => navigate(item.id)}
            >
              <span className="nav-icon">{item.icon}</span>
              {item.label}
            </button>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <div className="theme-toggle">
            <svg className="nav-icon" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 3a9 9 0 1 0 0 18c1.6 0 2.3-1.5 1.5-2.8A2.1 2.1 0 0 1 15.3 15H18a3 3 0 0 0 3-3 9 9 0 0 0-9-9Z"
                fill="none" stroke="currentColor" strokeWidth="1.7" />
              <circle cx="7" cy="12" r="1.25" />
              <circle cx="10" cy="8" r="1.25" />
              <circle cx="15" cy="8.5" r="1.25" />
            </svg>
            主题
            <span className="theme-track" role="group" aria-label="主题">
              <button
                type="button"
                aria-label="亮色主题"
                title="亮色主题"
                aria-pressed={theme === 'light'}
                disabled={theme === 'light'}
                onClick={() => setTheme('light')}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
                </svg>
              </button>
              <button
                type="button"
                aria-label="暗色主题"
                title="暗色主题"
                aria-pressed={theme === 'dark'}
                disabled={theme === 'dark'}
                onClick={() => setTheme('dark')}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" />
                </svg>
              </button>
            </span>
          </div>

          <div className="sidebar-foot">
            <div className="dot" />
            本机运行 · 仅监听 127.0.0.1
          </div>
        </div>
      </aside>

      <main className="main">
        <div className={`view-slot ${view === 'chat' ? '' : 'hidden'}`}>
          <ChatPage active={view === 'chat'} onNavigate={navigate} onOpenIssue={openIssue} />
        </div>
        {view === 'machines' && <MachinesPage />}
        {view === 'credentials' && <CredentialsPage />}
        {view === 'settings' && <SettingsPage />}
        {view === 'voice' && <VoiceSettingsPage />}
        {view === 'issues' && <IssuesPage focusId={issueFocusId} onOpenRecord={openRecord} />}
        {view === 'records' && (
          <RecordsPage
            focusIssueId={recordsFocus?.issueId ?? null}
            onBack={recordsFocus ? backFromRecord : undefined}
            onOpenIssue={openIssue}
          />
        )}
      </main>
    </div>
  );
}
