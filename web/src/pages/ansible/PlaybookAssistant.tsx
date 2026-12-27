import { useEffect, useRef, useState } from 'react';
import { api, streamRequest } from '../../api';
import { MarkdownContent } from '../../components/MarkdownContent';
import { VoiceButton, VoiceFeedback } from '../../voice/VoiceControl';
import { appendDictation, useVoiceInput } from '../../voice/useVoiceInput';
import type { Provider } from '../../types';
import { endpoint } from './model';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  entry: string;
  model: string;
  code?: string;
  warning?: string;
}

interface Props {
  bookId: string;
  name: string;
  isDraft: boolean;
  entry: string;
  source: string;
  visible: boolean;
  onApply: (code: string) => void;
  onHide: () => void;
}

export function PlaybookAssistant({ bookId, name, isDraft, entry, source, visible, onApply, onHide }: Props) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const controller = useRef<AbortController>();
  const transcript = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastBase = useRef<{ id: string; source: string }>();
  const provider = providers.find((p) => p.id === providerId);
  const voice = useVoiceInput();
  const historyUrl = endpoint + '/assistant/' + bookId;
  const generating = draft !== undefined;
  const busy = loading || generating || voice.active;
  useEffect(() => {
    if (!visible) voice.cancel();
  }, [visible]);
  useEffect(() => {
    const load = new AbortController();
    setLoading(true);
    Promise.all([
      api<Provider[]>('/api/providers', { signal: load.signal }),
      api<{ messages: Message[] }>(historyUrl, { signal: load.signal }),
    ])
      .then(([list, history]) => {
        if (load.signal.aborted) return;
        setProviders(list);
        setMessages(history.messages);
        const recent = history.messages.at(-1)?.model;
        setProviderId(
          list.find((p) => p.model === recent)?.id ?? list.find((p) => p.isDefault)?.id ?? list[0]?.id ?? '',
        );
        if (!list.length) setError('请先在模型设置中添加模型。');
      })
      .catch((err) => {
        if (!load.signal.aborted) setError(String(err));
      })
      .finally(() => {
        if (!load.signal.aborted) setLoading(false);
      });
    return () => {
      load.abort();
      controller.current?.abort();
    };
  }, [historyUrl]);
  useEffect(() => {
    const el = transcript.current;
    if (visible && el && follow.current) el.scrollTop = el.scrollHeight;
  }, [messages, draft, visible, error]);

  async function remove(id?: string) {
    if (busy || (!id && !window.confirm('清空这个 Playbook 的全部 AI 对话？'))) return;
    setLoading(true);
    try {
      await api(historyUrl + (id ? '/' + id : ''), { method: 'DELETE' });
      setMessages((old) => (id ? old.filter((m) => m.id !== id) : []));
      setError('');
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }

  async function send(question: string) {
    question = question.trim();
    if (!question || !provider || controller.current || busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setDraft('');
    setError('');
    if (question === input.trim()) setInput('');
    follow.current = true;
    let complete = false;
    try {
      await streamRequest(
        endpoint + '/assistant',
        { providerId, bookId, name, isDraft, entry, source, question },
        (event, data) => {
          if (abort.signal.aborted) return;
          if (event === 'token') setDraft((old) => (old ?? '') + data.text);
          if (event === 'error') throw Error(data.message);
          if (event === 'sent' || event === 'answer') {
            setMessages((old) => [...old, data]);
            if (event === 'answer') {
              complete = true;
              lastBase.current = { id: data.id, source };
            }
          }
        },
        abort.signal,
      );
      if (!complete && !abort.signal.aborted) throw Error('回复中断，请重试');
    } catch (err) {
      if (!abort.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!complete) setInput((old) => old || question);
      setDraft(undefined);
      controller.current = undefined;
    }
  }

  function apply(msg: Message) {
    if (!msg.code || msg.entry !== entry) return;
    const base = lastBase.current;
    if (
      (base?.id !== msg.id || source !== base.source) &&
      !window.confirm('用这份回答替换编辑器中的当前内容？')
    )
      return;
    onApply(msg.code);
  }

  return (
    <section className="ab-ai" hidden={!visible} aria-label="Playbook AI 助手">
      <div className="row ab-ai-title">
        <strong>AI 助手</strong>
        <div className="spacer" />
        {!!messages.length && (
          <button className="ab-action" disabled={busy} onClick={() => remove()}>
            清空对话
          </button>
        )}
        <button className="icon-btn" onClick={onHide} aria-label="收起 AI 助手">
          ×
        </button>
      </div>
      <div
        className="ab-ai-thread"
        ref={transcript}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 45;
        }}
      >
        {messages.map((msg, i) => (
          <article key={msg.id}>
            <div className="row ab-ai-meta">
              <small className="muted">
                {msg.role === 'user' ? '你' : msg.model}
                {msg.entry !== entry ? ' · ' + msg.entry : ''}
              </small>
              <button
                className="ab-action ab-delete"
                title="删除这条消息"
                aria-label={'删除第 ' + (i + 1) + ' 条消息'}
                disabled={busy}
                onClick={() => remove(msg.id)}
              >
                删除
              </button>
            </div>
            {msg.role === 'user' ? (
              <p className="ab-ai-user">{msg.content}</p>
            ) : (
              <>
                <MarkdownContent content={msg.content} />
                {msg.warning && <p className="warn-text">{msg.warning}</p>}
                {i === messages.length - 1 && msg.entry === entry && msg.warning && (
                  <button
                    className="btn small"
                    disabled={busy}
                    onClick={() =>
                      send('请修正上次回答，逐个 play 使用 hosts: all，只返回一个完整有效的 YAML 代码块。')
                    }
                  >
                    请 AI 修正
                  </button>
                )}
                {msg.code && msg.entry === entry && (
                  <button
                    className="btn small primary"
                    disabled={busy || source === msg.code}
                    onClick={() => apply(msg)}
                  >
                    {source === msg.code ? '已与编辑器一致' : '应用到编辑器'}
                  </button>
                )}
              </>
            )}
          </article>
        ))}
        {generating && (
          <article>
            <small className="muted">
              {provider?.model} · {draft ? '生成中…' : '正在等待回复…'}
            </small>
            <div className="ab-ai-stream">{draft}</div>
          </article>
        )}
        {error && (
          <p role="alert" className="ab-ai-error">
            {error}
          </p>
        )}
      </div>
      <div className="ab-ai-input">
        <VoiceFeedback voice={voice} />
        <textarea
          rows={3}
          aria-label="向 Playbook 助手提问"
          disabled={voice.active}
          value={voice.active ? appendDictation(input, voice.partial) : input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send(input);
            }
          }}
        />
        <div className="row">
          <select
            aria-label="选择助手模型"
            value={providerId}
            disabled={busy}
            onChange={(e) => setProviderId(e.target.value)}
          >
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.model}
              </option>
            ))}
          </select>
          <VoiceButton
            voice={voice}
            disabled={loading || generating}
            onComplete={(text) => setInput((old) => appendDictation(old, text))}
          />
          {generating ? (
            <button className="btn small" onClick={() => controller.current?.abort()}>
              停止
            </button>
          ) : (
            <button
              className="btn primary small"
              disabled={busy || !provider || !input.trim()}
              onClick={() => send(input)}
            >
              发送
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
