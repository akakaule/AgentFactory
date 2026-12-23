import { useCallback } from 'react';
import '../styles/list.css';
import type { Task } from '../types.js';
import { api } from '../api.js';
import { matchesTaskFilter, useEventQuery } from '../useQuery.js';
import { shortTime } from '../time.js';
import { STATUS_LABELS, STATUS_COLORS } from '../status.js';

interface Props {
  wsFilter: string; // 'all' or a workspace slug — same filter the board uses
  query: string;    // the shared header search input
  multiWs?: boolean | undefined;
  onOpen: (key: string) => void;
}

export function ArchiveView({ wsFilter, query, multiWs, onOpen }: Props) {
  const fetcher = useCallback(() => api.listTasks({ archived: true }), []);
  const { data: tasks } = useEventQuery<Task[]>(fetcher, []);

  const rows = tasks
    .filter((t) => matchesTaskFilter(t, wsFilter, query))
    .sort((x, y) => Date.parse(y.archivedAt ?? y.updatedAt) - Date.parse(x.archivedAt ?? x.updatedAt));

  return (
    <div className="af-list">
      <div className="af-list-inner">
        <table className="lst">
          <thead>
            <tr>
              <th style={{ width: 70 }}>Key</th>
              <th>Title</th>
              {multiWs && <th style={{ width: 110 }}>Workspace</th>}
              <th style={{ width: 130 }}>Status</th>
              <th style={{ width: 110 }}>Archived</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.key} onClick={() => onOpen(t.key)}>
                <td className="k c-key">{t.key}</td>
                <td className="ti c-title">{t.title}</td>
                {multiWs && <td className="k c-ws">{t.workspace}</td>}
                <td className="c-status">
                  <span className="st" style={{ color: STATUS_COLORS[t.status] }}>
                    <span className="dot" style={{ background: STATUS_COLORS[t.status] }}></span>
                    {STATUS_LABELS[t.status]}
                  </span>
                </td>
                <td className="k c-time" style={{ color: 'var(--ink-3)' }}>{t.archivedAt ? shortTime(t.archivedAt) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && (
          <div className="af-col-empty" style={{ padding: 16 }}>No archived tasks.</div>
        )}
      </div>
    </div>
  );
}
