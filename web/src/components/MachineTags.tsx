import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from './Modal';

interface ListProps {
  tags: string[];
  onRemove?: (index: number) => void;
  disabled?: boolean;
}

export function MachineTagList({ tags, onRemove, disabled }: ListProps) {
  return (
    <div className="machine-tag-list">
      {tags.length === 0 ? <span className="muted small-text">暂无标签</span> : null}
      {tags.map((tag, index) => (
        <span className="machine-tag" key={index}>
          <span className="machine-tag-text">{tag}</span>
          {onRemove && (
            <button type="button" className="machine-tag-remove" aria-label={`删除标签 ${tag}`}
              title={`删除 ${tag}`} disabled={disabled} onClick={() => onRemove(index)}>×</button>
          )}
        </span>
      ))}
    </div>
  );
}

interface PreviewProps {
  tags: string[];
  onMore: () => void;
  onAdd: () => void;
}

export function MachineTagPreview({ tags, onMore, onAdd }: PreviewProps) {
  const container = useRef<HTMLDivElement>(null);
  const measurement = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);

  useLayoutEffect(() => {
    const box = container.current;
    const sizing = measurement.current;
    if (!box || !sizing) return;

    const measure = () => {
      const available = box.clientWidth;
      const children = Array.from(sizing.children);
      const tagWidths = children.slice(0, tags.length).map((child) => child.getBoundingClientRect().width);
      const moreWidth = children[tags.length]?.getBoundingClientRect().width ?? 0;
      const addWidth = children[tags.length + 1]?.getBoundingClientRect().width ?? 0;
      const gap = Number.parseFloat(getComputedStyle(sizing).columnGap) || 0;
      const total = tagWidths.reduce((sum, width) => sum + width, addWidth) + tags.length * gap;
      if (total <= available) {
        setCount(tags.length);
        return;
      }
      let width = moreWidth + gap + addWidth;
      let fits = 0;
      for (const tagWidth of tagWidths) {
        if (width + gap + tagWidth > available) break;
        width += gap + tagWidth;
        fits++;
      }
      setCount(fits);
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(sizing);
    return () => observer.disconnect();
  }, [tags]);

  return (
    <div className="machine-tags-preview" ref={container}>
      {tags.slice(0, count).map((tag, index) => (
        <span className="machine-tag" key={index}>{tag}</span>
      ))}
      {count < tags.length && (
        <button type="button" className="machine-tags-more" onClick={onMore}
          title="查看所有标签" aria-label={`查看全部 ${tags.length} 个标签`}>…</button>
      )}
      <button type="button" className="machine-tags-add" onClick={onAdd}
        title="添加或编辑标签" aria-label="添加或编辑机器描述">＋</button>
      <div className="machine-tags-measure" ref={measurement} aria-hidden="true">
        {tags.map((tag, index) => <span className="machine-tag" key={index}>{tag}</span>)}
        <span className="machine-tags-more">…</span>
        <span className="machine-tags-add">＋</span>
      </div>
    </div>
  );
}

interface EditorProps {
  tags: string[];
  onChange: (tags: string[]) => void;
  disabled?: boolean;
}

export function MachineTagEditor({ tags, onChange, disabled }: EditorProps) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const value = draft.trim();
  const duplicate = value.length > 0 && tags.includes(value);

  const open = () => {
    setDraft('');
    setAdding(true);
  };
  const addTag = () => {
    if (!value || duplicate || disabled) return;
    onChange([...tags, value]);
    setAdding(false);
  };

  return (
    <section className="tag-editor">
      <strong>机器标签</strong>
      <MachineTagList tags={tags} disabled={disabled}
        onRemove={(index) => onChange(tags.filter((_, i) => i !== index))} />
      <div>
        <button type="button" className="btn ghost small" disabled={disabled} onClick={open}>＋ 添加标签</button>
      </div>
      {adding && createPortal(
        <Modal title="添加标签" compact onClose={() => setAdding(false)}
          footer={<>
            <button type="button" className="btn ghost" onClick={() => setAdding(false)}>取消</button>
            <button type="button" className="btn primary" disabled={!value || duplicate} onClick={addTag}>添加</button>
          </>}>
          <label className="field">
            <span>标签内容</span>
            <input autoFocus aria-label="标签内容" value={draft}
              placeholder="例如 K8s Master、生产环境"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter') { event.preventDefault(); addTag(); }
                if (event.key === 'Escape') setAdding(false);
              }} />
          </label>
          {duplicate && <p className="muted small-text" role="status">已存在相同标签</p>}
        </Modal>,
        document.body,
      )}
    </section>
  );
}
