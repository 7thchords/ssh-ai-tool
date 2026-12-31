import { useEffect, useState } from 'react';
import { api } from '../api';
import type { LiveChat } from '../pages/useSshChats';
import type { SessionRecord } from '../types';
import { Modal } from './Modal';

const RECENT_COUNT = 6;

interface Props {
  current?: string;
  live: LiveChat[];
  locked: boolean;
  onReturn?: () => void;
  revision: number;
  onOpen: (session?: SessionRecord) => void;
  onDelete: (id: string) => void;
}

export function ConversationList({ current, live, locked, revision, onOpen, onDelete, onReturn }: Props) {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<SessionRecord>();
  const [title, setTitle] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api<SessionRecord[]>('/api/sessions', { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted) setSessions(items);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [revision, retry]);

  const close = () => {
    setEditing(undefined);
    setError('');
    setDeleting(false);
  };

  const submit = async () => {
    if (!editing || saving || locked) return;
    setSaving(true);
    try {
      const path = '/api/sessions/' + editing.id;
      if (deleting) {
        await api(path, { method: 'DELETE' });
        setSessions((list) => list.filter((item) => item.id !== editing.id));
        onDelete(editing.id);
      } else {
        const updated = await api<SessionRecord>(path, { method: 'PATCH', body: JSON.stringify({ title }) });
        setSessions((list) => list.map((item) => item.id === updated.id ? updated : item));
      }
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const activity = new Map(live.map(chat => [chat.session.id, chat.activity]));
  const visible = expanded ? sessions : sessions.slice(0, RECENT_COUNT);
  const selected = sessions.find((item) => item.id === current);
  if (!expanded && selected && !visible.includes(selected)) visible[RECENT_COUNT - 1] = selected;

  return (
    <>
      {locked && onReturn ? (
        <button className="nav-item new-conversation" onClick={onReturn}>← 返回当前对话</button>
      ) : (
        <button className="nav-item new-conversation" disabled={locked} onClick={() => onOpen()}>
          <span aria-hidden="true">＋</span> 新对话
        </button>
      )}
      <div className="conversation-label">历史对话</div>
      <div className="conversation-list" aria-label="历史对话">
        {error && !editing ? (
          <button className="nav-item" title={error} onClick={() => { setError(''); setRetry((n) => n + 1); }}>
            加载失败，点击重试
          </button>
        ) : sessions.length === 0 ? <div className="conversation-empty">发送首条消息后保存在这里</div> : null}
        {visible.map((item) => (
          <div key={item.id} className={`conversation-row ${current === item.id ? 'selected' : ''}`}>
            {activity.get(item.id) === 'approval' && <span className="ssh-activity approval" title="等待命令确认" />}
            {activity.get(item.id) === 'running' && <span className="ssh-activity running" title="正在执行" />}
            <button className="conversation-title" onClick={() => onOpen(item)} disabled={locked && !activity.has(item.id)}
              aria-current={current === item.id ? 'page' : undefined}
              title={`${item.title}\n${item.machineName ?? ''} · ${new Date(item.updatedAt).toLocaleString()}`}>
              {item.title}
            </button>
            <button className="icon-btn" aria-label={`管理对话 ${item.title}`} disabled={locked}
              onClick={() => { setEditing(item); setTitle(item.title); setError(''); }}>⋯</button>
          </div>
        ))}
      </div>
      {sessions.length > RECENT_COUNT && (
        <button className="nav-item more-conversations" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起历史对话' : `展开更多（${sessions.length - RECENT_COUNT}）`}
        </button>
      )}
      {editing && (
        <Modal title={deleting ? '删除对话' : '管理对话'} onClose={() => !saving && close()}
          footer={<>
            {!deleting && <button className="btn danger" disabled={saving}
              onClick={() => setDeleting(true)}>删除对话</button>}
            <div className="spacer" />
            <button className="btn ghost" disabled={saving} onClick={close}>取消</button>
            <button className={deleting ? 'btn danger' : 'btn primary'}
              disabled={saving || (!deleting && !title.trim())} onClick={submit}>
              {deleting ? '确认删除' : '保存'}
            </button>
          </>}>
          {error && <div className="banner error">{error}</div>}
          {deleting ? <p>确定删除「{editing.title}」和全部消息吗？删除后无法恢复。命令审计流水将保留。</p> : (
            <label className="field">
              <span>对话标题</span>
              <input autoFocus maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && title.trim()) void submit();
                }} />
            </label>
          )}
        </Modal>
      )}
    </>
  );
}
