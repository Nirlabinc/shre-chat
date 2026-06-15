import React, { useEffect, useMemo, useState } from 'react';
import { fetchAgentWorkspace, type AgentWorkspaceSummary } from '../lib/agent-workspace';

function statusColor(ok: boolean) {
  return ok ? 'var(--c-success)' : 'var(--c-warning)';
}

function formatAge(iso: string) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diff = Date.now() - ts;
  const minutes = Math.max(0, Math.round(diff / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function AgentWorkspacePanel({
  onUsePrompt,
}: {
  onUsePrompt?: (prompt: string, agentId?: string) => void;
}) {
  const [summary, setSummary] = useState<AgentWorkspaceSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchAgentWorkspace()
      .then((data) => {
        if (cancelled) return;
        setSummary(data);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err?.message || 'Failed to load workspace');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const activeServices = useMemo(() => {
    if (!summary) return 0;
    return [summary.status.router.ok, summary.status.terminal.ok, summary.status.openclaw.configured].filter(
      Boolean,
    ).length;
  }, [summary]);

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center" style={{ color: 'var(--c-text-3)' }}>
        Loading agent workspace...
      </div>
    );
  }

  if (error || !summary) {
    return (
      <div className="h-full flex items-center justify-center px-6" style={{ color: 'var(--c-danger)' }}>
        {error || 'Agent workspace unavailable'}
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto" style={{ background: 'var(--c-bg-main)' }}>
      <div className="mx-auto max-w-6xl px-4 py-4 space-y-4">
        <section className="grid gap-3 lg:grid-cols-[1.2fr_0.8fr]">
          <div className="rounded-lg border p-4" style={{ borderColor: 'var(--c-border-1)', background: 'var(--c-bg-2)' }}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold" style={{ color: 'var(--c-text-1)' }}>
                  Agent Conversation Workspace
                </h2>
                <p className="mt-1 text-xs leading-5" style={{ color: 'var(--c-text-2)' }}>
                  {summary.objective}
                </p>
              </div>
              <span
                className="shrink-0 rounded px-2 py-1 text-[11px]"
                style={{ color: 'var(--c-text-1)', background: 'var(--c-accent-soft)' }}
              >
                {activeServices}/3 online
              </span>
            </div>
            <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {Object.entries(summary.architecture).map(([key, item]) => (
                <div key={key} className="rounded border px-3 py-2" style={{ borderColor: 'var(--c-border-2)' }}>
                  <div className="text-[11px] font-semibold uppercase" style={{ color: 'var(--c-text-3)' }}>
                    {item.service}
                  </div>
                  <div className="mt-1 text-xs" style={{ color: 'var(--c-text-1)' }}>
                    {item.port ? `:${item.port}` : item.url || key}
                  </div>
                  <div className="mt-1 text-[11px] leading-4" style={{ color: 'var(--c-text-3)' }}>
                    {item.role}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-lg border p-4" style={{ borderColor: 'var(--c-border-1)', background: 'var(--c-bg-2)' }}>
            <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-1)' }}>
              Runtime Status
            </h3>
            <div className="mt-3 space-y-2 text-xs">
              <StatusRow label="shre-router" ok={summary.status.router.ok} detail={summary.status.router.status || summary.status.router.error || 'unknown'} />
              <StatusRow label="shre-terminal" ok={summary.status.terminal.ok} detail={summary.status.terminal.status || summary.status.terminal.error || 'optional'} />
              <StatusRow
                label="OpenClaw config"
                ok={summary.status.openclaw.configured}
                detail={`${summary.status.openclaw.agentCount} agents, ${summary.status.openclaw.authProfileCount} auth profiles`}
              />
              <StatusRow
                label="Gateway token"
                ok={summary.status.openclaw.hasGatewayToken}
                detail={summary.status.openclaw.hasGatewayToken ? 'present, hidden' : 'not found'}
              />
            </div>
          </div>
        </section>

        <section className="grid gap-3 lg:grid-cols-3">
          <div className="rounded-lg border p-4 lg:col-span-2" style={{ borderColor: 'var(--c-border-1)', background: 'var(--c-bg-2)' }}>
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-1)' }}>
                CLI Sessions Ready For UI Migration
              </h3>
              <span className="text-[11px]" style={{ color: 'var(--c-text-3)' }}>
                {summary.status.cli.root}
              </span>
            </div>
            <div className="mt-3 divide-y" style={{ borderColor: 'var(--c-border-2)' }}>
              {summary.status.cli.sessions.length === 0 ? (
                <div className="py-5 text-xs" style={{ color: 'var(--c-text-3)' }}>
                  No CLI ledgers found yet.
                </div>
              ) : (
                summary.status.cli.sessions.map((session) => (
                  <button
                    key={session.id}
                    className="w-full py-2 text-left transition-colors hover:bg-white/5"
                    onClick={() =>
                      onUsePrompt?.(
                        `Continue CLI session ${session.id}. Summarize the prior ledger, identify the next useful action, and continue in this UI.`,
                        session.agentId,
                      )
                    }
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium" style={{ color: 'var(--c-text-1)' }}>
                          {session.title}
                        </div>
                        <div className="mt-0.5 text-[11px]" style={{ color: 'var(--c-text-3)' }}>
                          {session.agentId} · {session.type} · {session.messageCount} messages
                        </div>
                      </div>
                      <span className="shrink-0 text-[11px]" style={{ color: 'var(--c-text-3)' }}>
                        {formatAge(session.updatedAt)}
                      </span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="rounded-lg border p-4" style={{ borderColor: 'var(--c-border-1)', background: 'var(--c-bg-2)' }}>
            <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-1)' }}>
              Hermes
            </h3>
            <p className="mt-2 text-xs leading-5" style={{ color: 'var(--c-text-2)' }}>
              {summary.status.hermes.role}. Routed through {summary.status.hermes.routingBoundary}.
            </p>
            <button
              className="mt-3 rounded px-3 py-2 text-xs font-medium"
              style={{ color: 'var(--c-on-accent)', background: 'var(--c-accent)' }}
              onClick={() =>
                onUsePrompt?.(
                  'Hermes, route this conversation to the right agent, explain your routing decision, and list any approval gates before action.',
                  'hermes',
                )
              }
            >
              Start with Hermes
            </button>
          </div>
        </section>

        <section className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-lg border p-4" style={{ borderColor: 'var(--c-border-1)', background: 'var(--c-bg-2)' }}>
            <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-1)' }}>
              Implementation Tasks
            </h3>
            <div className="mt-3 space-y-2">
              {summary.tasks.map((task) => (
                <div key={task.id} className="flex items-center gap-2 text-xs">
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{
                      background: task.status === 'implemented' ? 'var(--c-success)' : 'var(--c-warning)',
                    }}
                  />
                  <span style={{ color: 'var(--c-text-2)' }}>{task.title}</span>
                  <span className="ml-auto text-[10px] uppercase" style={{ color: 'var(--c-text-4)' }}>
                    {task.status}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-lg border p-4" style={{ borderColor: 'var(--c-border-1)', background: 'var(--c-bg-2)' }}>
            <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-1)' }}>
              Training Path
            </h3>
            <div className="mt-2 text-xs" style={{ color: 'var(--c-text-3)' }}>
              {summary.status.training.service} · {summary.status.training.mode}
            </div>
            <div className="mt-3 space-y-2">
              {summary.status.training.nextActions.map((item) => (
                <div key={item} className="text-xs leading-5" style={{ color: 'var(--c-text-2)' }}>
                  {item}
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

function StatusRow({ label, ok, detail }: { label: string; ok: boolean; detail: string | number }) {
  return (
    <div className="flex items-center gap-2">
      <span className="h-2 w-2 rounded-full" style={{ background: statusColor(ok) }} />
      <span className="font-medium" style={{ color: 'var(--c-text-1)' }}>
        {label}
      </span>
      <span className="ml-auto truncate" style={{ color: 'var(--c-text-3)' }}>
        {detail}
      </span>
    </div>
  );
}

