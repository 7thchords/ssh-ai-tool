import { lazy, Suspense, useEffect, useState } from 'react';
import { readTheme, saveTheme, type Theme } from './theme';
import ChatPage from './pages/ChatPage';
import { useSshChats } from './pages/useSshChats';
import CredentialsPage from './pages/CredentialsPage';
import IssuesPage from './pages/IssuesPage';
import MachinesPage from './pages/MachinesPage';
import RecordsPage from './pages/RecordsPage';
import SettingsPage from './pages/SettingsPage';
import VoiceSettingsPage from './pages/VoiceSettingsPage';

const AnsiblePage = lazy(() => import('./pages/ansible/AnsiblePage'));
const TerminalPage = lazy(() => import('./pages/TerminalPage'));

// Keep the previous summary workflow available for a future release.
const showIssues = false;

type View = 'chat' | 'machines' | 'credentials' | 'settings' | 'voice' | 'ssh' | 'ansible' | 'issues' | 'records';

const NAV: Array<{ id: View; label: string; icon: React.ReactNode }> = [
  { id: 'machines', label: '机器', icon: '▤' },
  { id: 'credentials', label: '凭据', icon: '⚿' },
  { id: 'settings', label: '模型设置', icon: '⚙' },
  ...(showIssues ? [{ id: 'issues' as const, label: '问题汇总', icon: '▦' }] : []),
  {
    id: 'voice',
    label: '语音设置',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" style={{ verticalAlign: 'middle' }}>
        <rect x="9" y="3" width="6" height="12" rx="3" />
        <path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6" />
      </svg>
    ),
  },
  {
    id: 'ssh', label: 'SSH 连接',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ verticalAlign: 'middle' }}>
        <rect x="2" y="4" width="20" height="16" rx="3" />
        <path d="m6 9 3 3-3 3m6 0h5" />
      </svg>
    ),
  },
  {
    id: 'ansible', label: 'Ansible',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ verticalAlign: 'middle' }}>
        <rect x="9" y="2" width="6" height="6" rx="1" />
        <path d="M12 8v5m-7 3v-3h14v3" />
        <rect x="2" y="16" width="6" height="6" rx="1" />
        <rect x="16" y="16" width="6" height="6" rx="1" />
      </svg>
    ),
  },
];

export default function App() {
  const [sidebar, setSidebar] = useState<HTMLDivElement | null>(null);
  const [view, setView] = useState<View>('chat');
  const [terminalOpened, setTerminalOpened] = useState(false);
  const chats = useSshChats();
  const mainChat = view === 'chat' && !chats.historyId;
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [themeError, setThemeError] = useState('');
  const [issueFocusId, setIssueFocusId] = useState<string | null>(null);
  const [recordsFocus, setRecordsFocus] = useState<{ issueId: string } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const changeTheme = (next: Theme) => {
    try {
      saveTheme(next);
      setTheme(next);
      setThemeError('');
    } catch {
      setThemeError('主题设置保存失败，请重试');
    }
  };

  const navigate = (next: View) => {
    if (next === 'ssh') {
      setTerminalOpened(true);
      chats.select(undefined);
    }
    setView(next);
    if (next !== 'issues') setIssueFocusId(null);
    if (next !== 'records') setRecordsFocus(null);
  };

  const openIssue = (issueId: string) => {
    setIssueFocusId(issueId);
    setView('issues');
  };

  const openRecord = (issueId: string) => {
    setRecordsFocus({ issueId });
    setView('records');
  };

  const backFromRecord = () => {
    const issueId = recordsFocus?.issueId ?? null;
    setRecordsFocus(null);
    setIssueFocusId(issueId);
    setView('issues');
  };

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">›_</span>
          <div>
            <div className="brand-name">SSH AI运维平台</div>
          </div>
        </div>

        <nav className="nav">
          {NAV.map((item) => (
            <button
              key={item.id}
              lang={item.id === 'ansible' ? 'en' : 'zh-CN'}
              className={`nav-item ${view === item.id ? 'active' : ''}`}
              onClick={() => navigate(item.id)}
            >
              <span className="nav-icon">{item.icon}</span>
              {item.label}
            </button>
          ))}
        </nav>

        <div className="conversation-slot" ref={setSidebar} />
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
                onClick={() => changeTheme('light')}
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
                onClick={() => changeTheme('dark')}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" />
                </svg>
              </button>
            </span>
          </div>

          {themeError && <p className="muted small-text" role="alert">{themeError}</p>}
          <div className="sidebar-foot">
            <div className="dot" />
            本机运行 · 仅监听 127.0.0.1
          </div>
        </div>
      </aside>

      <main className="main">
        <div className={`view-slot ${mainChat ? '' : 'hidden'}`}>
          <ChatPage chats={chats} sidebar={sidebar} showIssues={showIssues} active={mainChat}
            onNavigate={navigate} onOpenIssue={openIssue} />
        </div>
        {chats.entries.map(chat => {
          const full = view === 'chat' && chats.historyId === chat.session.id;
          const dock = view === 'ssh' ? chat.outlet : undefined;
          return (
            <div key={chat.session.id} className={`view-slot ${full ? '' : 'hidden'}`}>
              <ChatPage chats={chats} live={chat} dock={dock} sidebar={null} showIssues={false}
                active={full || !!dock} onNavigate={navigate} onOpenIssue={openIssue} />
            </div>
          );
        })}
        {terminalOpened && (
          <div className={`view-slot ${view === 'ssh' ? '' : 'hidden'}`}>
            <Suspense fallback={<div className="page muted">正在加载终端…</div>}>
              <TerminalPage chats={chats} active={view === 'ssh'} onManage={() => navigate('machines')} />
            </Suspense>
          </div>
        )}
        {view === 'ansible' && (
          <Suspense fallback={<div className="page muted">正在加载 Ansible…</div>}>
            <AnsiblePage theme={theme} manage={() => navigate('machines')} />
          </Suspense>
        )}
        {view === 'machines' && <MachinesPage />}
        {view === 'credentials' && <CredentialsPage />}
        {view === 'settings' && <SettingsPage />}
        {view === 'voice' && <VoiceSettingsPage />}
        {showIssues && view === 'issues' && <IssuesPage focusId={issueFocusId} onOpenRecord={openRecord} />}
        {showIssues && view === 'records' && (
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
