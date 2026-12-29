export type ProviderId = 'agy' | 'claude' | 'codex';

export type ProviderSelection = ProviderId | 'auto';

export type AgentRole = 'default' | 'planner' | 'coder' | 'reviewer';

export type LiveActivity =
  | 'thinking'
  | 'reading'
  | 'editing'
  | 'testing'
  | 'approval'
  | 'success'
  | 'error';

export type LiveEventKind =
  | 'thought'
  | 'tool_start'
  | 'tool_end'
  | 'provider_switch'
  | 'done'
  | 'error';

export interface LiveStep {
  id: string;
  kind: LiveEventKind;
  label: string;
  target?: string;
  toolName?: ToolName;
  status: 'running' | 'ok' | 'error';
  startedAt: number;
  durationMs?: number;
}

export interface TurnTrace {
  provider: ProviderId | null;
  role: AgentRole;
  ok: boolean;
  totalDurationMs: number;
  steps: LiveStep[];
  createdAt: string;
}

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  binary: string;
  status: 'connected' | 'missing';
  path: string | null;
  version: string | null;
  checkedAt: string;
}

export type ToolName =
  | 'list_files'
  | 'read_file'
  | 'search_code'
  | 'apply_edit'
  | 'create_file'
  | 'edit_file'
  | 'delete_file'
  | 'rename_file'
  | 'apply_patch'
  | 'run_command'
  | 'undo_last_edit';

export interface ToolCall {
  name: ToolName;
  args: Record<string, unknown>;
}

export interface ToolResult {
  name: ToolName;
  ok: boolean;
  output: string;
  diff?: string;
  filePath?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

export type PendingApproval =
  | {
      kind: 'edit';
      filePath: string;
      diff: string;
      summary: string;
      resolve: (approved: boolean) => void;
    }
  | {
      kind: 'command';
      command: string;
      cwd: string;
      resolve: (approved: boolean) => void;
    }
  | {
      kind: 'skill';
      skillName: string;
      summary: string;
      findingsCount: number;
      resolve: (approved: boolean) => void;
    }
  | {
      kind: 'commit';
      message: string;
      stageAll: boolean;
      statusSummary: string;
      resolve: (approved: boolean) => void;
    }
  | {
      kind: 'trust';
      cwd: string;
      hooksCount: number;
      resolve: (approved: boolean) => void;
    }
  | {
      kind: 'plan';
      planId: string;
      summary: string;
      taskCount: number;
      preview: string;
      resolve: (approved: boolean) => void;
    };

export type PendingApprovalInput =
  | {
      kind: 'edit';
      filePath: string;
      diff: string;
      summary: string;
    }
  | {
      kind: 'command';
      command: string;
      cwd: string;
    }
  | {
      kind: 'skill';
      skillName: string;
      summary: string;
      findingsCount: number;
    }
  | {
      kind: 'commit';
      message: string;
      stageAll: boolean;
      statusSummary: string;
    }
  | {
      kind: 'trust';
      cwd: string;
      hooksCount: number;
    }
  | {
      kind: 'plan';
      planId: string;
      summary: string;
      taskCount: number;
      preview: string;
    };

export type SystemTone = 'info' | 'success' | 'warning' | 'error';

export type FeedItem =
  | {
      id: string;
      kind: 'user';
      text: string;
      timestamp: string;
    }
  | {
      id: string;
      kind: 'assistant';
      provider: ProviderId;
      role?: AgentRole;
      text: string;
      streaming?: boolean;
      timestamp: string;
    }
  | {
      id: string;
      kind: 'tool';
      name: ToolName;
      ok: boolean;
      summary: string;
      output: string;
      diff?: string;
      filePath?: string;
      timestamp: string;
    }
  | {
      id: string;
      kind: 'system';
      tone: SystemTone;
      text: string;
      diff?: string;
      timestamp: string;
    }
  | {
      id: string;
      kind: 'trace_summary';
      ok: boolean;
      durationMs: number;
      stepCount: number;
      timestamp: string;
    };

export interface UndoSnapshot {
  filePath: string;
  previousContent: string;
  newContent: string;
  diff: string;
  timestamp: string;
}

export interface SessionMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  provider?: ProviderId;
  timestamp: string;
}

export interface SessionAction {
  type: 'tool' | 'provider' | 'command' | 'system';
  name: string;
  summary: string;
  ok: boolean;
  timestamp: string;
}

export interface SessionData {
  version: 1;
  sessionId?: string;
  cwd: string;
  selectedProvider: ProviderSelection;
  createdAt: string;
  updatedAt: string;
  messages: SessionMessage[];
  actions: SessionAction[];
  lastUndo: UndoSnapshot | null;
  activePlan: string | null;
  touchedFiles: string[];
  activeSkills: string[];
  pinnedFiles: string[];
}
