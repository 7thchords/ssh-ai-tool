import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { modes, states, type Job } from './model';

const labels = { mode: '模式', name: '主机名', host: 'IP 地址', state: '状态', started: '开始时间' };
type Column = keyof typeof labels;
export const filterColumns = Object.keys(labels) as Column[];
export type JobFilters = Partial<{
  mode: string[];
  state: string[];
  name: string;
  host: string;
  started: { from: string; until: string };
}>;

export function filterJobs(jobs: Job[], filters: JobFilters) {
  const { mode, state, started } = filters;
  const name = filters.name?.toLowerCase();
  const host = filters.host?.toLowerCase();
  const from = started?.from ? Date.parse(started.from) : -Infinity;
  // The picker has minute precision. Include the entire final minute.
  const end = started?.until ? Date.parse(started.until) + 60000 : Infinity;
  return jobs.filter((job) => {
    if (mode && !mode.includes(job.mode)) return false;
    if (state && !state.includes(job.state)) return false;
    if (job.started < from || job.started >= end) return false;
    if (!name && !host) return true;
    // Both terms must describe the same machine in this task's snapshot.
    return job.targets.some(
      (t) => (!name || t.name.toLowerCase().includes(name)) && (!host || t.host.toLowerCase().includes(host)),
    );
  });
}

interface Props {
  column: Column;
  filters: JobFilters;
  onChange: (next: JobFilters) => void;
}

export function FilterHeading({ column, filters, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLFormElement>(null);
  const title = labels[column];
  const search = column === 'name' || column === 'host';
  const active = column in filters;
  const choices = column === 'mode' ? modes : states;

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current!;
    const form = menu.current!;
    function place() {
      const box = anchor.getBoundingClientRect();
      const width = form.offsetWidth;
      const height = form.offsetHeight;
      const above = box.bottom + height + 12 > window.innerHeight && box.top > height + 12;
      form.style.left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8)) + 'px';
      form.style.top =
        Math.max(8, above ? box.top - height - 6 : Math.min(box.bottom + 6, window.innerHeight - height - 8)) +
        'px';
    }
    function outside(event: Event) {
      if (!anchor.contains(event.target as Node) && !form.contains(event.target as Node)) setOpen(false);
    }
    place();
    form.querySelector('input')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  function apply(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const next = { ...filters };
    delete next[column];
    if (event) {
      const data = new FormData(event.currentTarget);
      if (column === 'name' || column === 'host') {
        const value = String(data.get('query') ?? '').trim();
        if (value) next[column] = value;
      } else if (column === 'started') {
        const from = String(data.get('from') ?? '');
        const until = String(data.get('until') ?? '');
        if (from && until && Date.parse(from) > Date.parse(until)) {
          const end = event.currentTarget.elements.namedItem('until') as HTMLInputElement;
          end.setCustomValidity('结束时间不能早于起始时间');
          end.reportValidity();
          return;
        }
        if (from || until) next.started = { from, until };
      } else {
        const selected = data.getAll('choice').map(String);
        if (selected.length && selected.length < Object.keys(choices).length) next[column] = selected;
      }
    }
    close();
    onChange(next);
  }

  return (
    <th scope="col">
      <button
        ref={trigger}
        type="button"
        className={'ab-filter-trigger' + (active ? ' filtered' : '')}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={active ? title + '（已筛选）' : '筛选' + title}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
        }}
      >
        {title}
        <svg aria-hidden="true" viewBox="0 0 12 12" width="12" height="12" fill="currentColor">
          <path d="M1.5 4h9L6 9z" />
        </svg>
      </button>
      {active && (
        <button
          type="button"
          className="ab-filter-reset"
          title="重置该列筛选"
          aria-label={'重置' + title + '筛选'}
          onClick={() => apply()}
        >
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12">
            <path d="M2.5 2.5l7 7m0-7l-7 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      )}
      {open && (
        <form
          ref={menu}
          className={'ab-filter-menu' + (search ? ' ab-filter-search' : '')}
          role="dialog"
          aria-label={'筛选' + title}
          onSubmit={apply}
          autoComplete="off"
          onInput={(event) => {
            (event.currentTarget.elements.namedItem('until') as HTMLInputElement | null)?.setCustomValidity('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              close();
            }
          }}
        >
          {search ? (
            <input
              name="query"
              type="search"
              aria-label={'搜索' + title}
              placeholder={'搜索' + title}
              defaultValue={filters[column] ?? ''}
            />
          ) : column === 'started' ? (
            <>
              <label>
                起始时间
                <input name="from" type="datetime-local" defaultValue={filters.started?.from} />
              </label>
              <label>
                结束时间
                <input name="until" type="datetime-local" defaultValue={filters.started?.until} />
              </label>
            </>
          ) : (
            Object.entries(choices).map(([value, label]) => (
              <label key={value} className="ab-filter-choice">
                <input
                  name="choice"
                  type="checkbox"
                  value={value}
                  defaultChecked={filters[column]?.includes(value)}
                />
                {label}
              </label>
            ))
          )}
          <div className="row">
            <button type="submit" className="btn small primary">
              {search ? '搜索' : '确定'}
            </button>
          </div>
        </form>
      )}
    </th>
  );
}
