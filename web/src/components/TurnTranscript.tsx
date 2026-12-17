import type { ArchivedTurn, Turn } from '../types';
import { MarkdownContent } from './MarkdownContent';

function timeLabel(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function TurnTranscript({
  turn,
  selected,
  selectable = true,
  onToggle,
  highlight,
}: {
  turn: Turn | ArchivedTurn;
  selected?: boolean;
  selectable?: boolean;
  onToggle?: () => void;
  highlight?: boolean;
}) {
  const archived = turn as ArchivedTurn;
  const assistant = turn.events.find((event) => event.type === 'assistant');
  const tools = turn.events.filter((event) => event.type === 'tool');

  return (
    <article className={`turn-card ${highlight ? 'highlight' : ''}`}>
      <header className="turn-head">
        {onToggle ? (
          <input
            type="checkbox"
            className="turn-check"
            checked={Boolean(selected)}
            disabled={!selectable}
            onChange={onToggle}
            title="选择这条 AI 回答及其命令"
          />
        ) : null}
        <span className="turn-time">{timeLabel(turn.startedAt)}</span>
        <span className={`badge ${turn.mode === 'rw' ? 'risk-L2' : 'risk-L0'}`}>
          {turn.mode === 'rw' ? '读写' : '只读'}
        </span>
        <span className="turn-session">会话 {turn.sessionId.slice(0, 6)}</span>
        {archived.continuedFrom ? <span className="badge soft">前日续接</span> : null}
        {archived.continuedTo ? <span className="badge soft">延续到次日</span> : null}
        {!assistant && !archived.continuedTo ? <span className="badge status-error">无回答</span> : null}
      </header>

      <div className="msg user turn-msg">
        <div className="msg-meta">
          <span>你</span>
        </div>
        <div className="msg-body">{turn.userText}</div>
      </div>

      {tools.map((tool) => (
        <details key={tool.id} className={`tool-card turn-tool ${tool.exitCode === 0 ? 'ok' : 'error'}`}>
          <summary className="tool-head">
            <span className="tool-chevron">▸</span>
            <span className="tool-name">{tool.tool}</span>
            <code className="tool-cmd">{tool.command}</code>
            <span className={`badge risk-${tool.risk}`}>{tool.risk}</span>
            <span className={`badge ${tool.exitCode === 0 ? 'status-ok' : 'status-error'}`}>
              {tool.exitCode === 0 ? '成功' : '失败'}
            </span>
          </summary>
          <div className="tool-body">
            <pre className="tool-command">{tool.command}</pre>
            {tool.output ? (
              <div className="tool-output-block">
                <div className="tool-output-meta">
                  输出
                  {tool.exitCode !== undefined && tool.exitCode !== null ? ` · exit ${tool.exitCode}` : ''}
                  {tool.durationMs !== undefined ? ` · ${tool.durationMs}ms` : ''}
                </div>
                <pre className="tool-output">{tool.output}</pre>
              </div>
            ) : null}
          </div>
        </details>
      ))}

      {assistant ? (
        <div className="msg assistant turn-msg">
          <div className="msg-meta">
            <span>助手</span>
          </div>
          <div className="msg-body">
            <MarkdownContent content={assistant.content} />
          </div>
        </div>
      ) : null}
    </article>
  );
}
