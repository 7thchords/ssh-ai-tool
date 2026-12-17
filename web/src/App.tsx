import { useEffect, useState } from 'react';
import ChatPage from './pages/ChatPage';
import CredentialsPage from './pages/CredentialsPage';
import IssuesPage from './pages/IssuesPage';
import MachinesPage from './pages/MachinesPage';
import RecordsPage from './pages/RecordsPage';
import SettingsPage from './pages/SettingsPage';

type View = 'chat' | 'machines' | 'credentials' | 'settings' | 'issues' | 'records';
type Theme = 'dark' | 'light';

const NAV: Array<{ id: View; label: string; icon: string }> = [
  { id: 'chat', label: '对话', icon: '◈' },
  { id: 'machines', label: '机器', icon: '▤' },
  { id: 'credentials', label: '凭据', icon: '⚿' },
  { id: 'settings', label: '模型设置', icon: '⚙' },
  { id: 'issues', label: '问题汇总', icon: '▦' },
  { id: 'records', label: '对话记录', icon: '☰' },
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
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
            title="切换界面主题"
          >
            {theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
          </button>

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
