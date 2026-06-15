export interface AgentWorkspaceSession {
  id: string;
  title: string;
  agentId: string;
  type: string;
  status: string;
  messageCount: number;
  updatedAt: string;
  taskId: string | null;
  projectId: string | null;
}

export interface AgentWorkspaceTask {
  id: string;
  title: string;
  status: 'implemented' | 'next' | string;
}

export interface AgentWorkspaceSummary {
  generatedAt: string;
  objective: string;
  architecture: Record<string, { service: string; port?: number; url?: string; role: string }>;
  status: {
    router: { ok: boolean; status: number; error?: string };
    terminal: { ok: boolean; status: number; error?: string };
    openclaw: {
      configured: boolean;
      configPath: string;
      gatewayPort: number;
      hasGatewayToken: boolean;
      agentCount: number;
      authProfileCount: number;
    };
    cli: {
      root: string;
      count: number;
      sessions: AgentWorkspaceSession[];
    };
    hermes: {
      id: string;
      role: string;
      implementedAs: string;
      routingBoundary: string;
    };
    training: {
      service: string;
      mode: string;
      nextActions: string[];
    };
  };
  terminalAgents: Array<Record<string, unknown>>;
  tasks: AgentWorkspaceTask[];
}

export async function fetchAgentWorkspace(): Promise<AgentWorkspaceSummary> {
  const res = await fetch('/api/agent-workspace');
  if (!res.ok) {
    throw new Error(`Agent workspace HTTP ${res.status}`);
  }
  return (await res.json()) as AgentWorkspaceSummary;
}

