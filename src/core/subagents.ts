import { getLanguageSystemInstruction } from './i18n.js';
import type { AgentRole, ToolName } from './types.js';

export interface SubagentConfig {
  role: AgentRole;
  label: string;
  readOnly: boolean;
  allowedTools: ReadonlySet<ToolName>;
  systemPromptSuffix: string;
}

const ALL_TOOLS: readonly ToolName[] = [
  'list_files',
  'read_file',
  'search_code',
  'apply_edit',
  'create_file',
  'edit_file',
  'delete_file',
  'rename_file',
  'apply_patch',
  'run_command',
  'undo_last_edit',
];

const PLANNER_TOOLS: readonly ToolName[] = [
  'list_files',
  'read_file',
  'search_code',
];

const REVIEWER_TOOLS: readonly ToolName[] = [
  'list_files',
  'read_file',
  'search_code',
  'run_command',
];

const SUBAGENTS: Record<AgentRole, SubagentConfig> = {
  default: {
    role: 'default',
    label: 'assistant',
    readOnly: false,
    allowedTools: new Set<ToolName>(ALL_TOOLS),
    systemPromptSuffix: '',
  },
  planner: {
    role: 'planner',
    label: 'planner',
    readOnly: true,
    allowedTools: new Set<ToolName>(PLANNER_TOOLS),
    systemPromptSuffix: [
      'RUOLO ATTIVO: PLANNER (SOLA LETTURA).',
      'Non modificare alcun file e non eseguire comandi shell.',
      'Usa solo list_files, read_file e search_code per studiare il repository.',
      'Produci un piano step-by-step chiaro e strutturato con:',
      '1. Obiettivo in breve',
      '2. File da toccare',
      '3. Ordine preciso delle modifiche',
      '4. Rischi / edge case',
      '5. Strategia di verifica finale.',
    ].join('\n'),
  },
  coder: {
    role: 'coder',
    label: 'coder',
    readOnly: false,
    allowedTools: new Set<ToolName>(ALL_TOOLS),
    systemPromptSuffix: [
      'RUOLO ATTIVO: CODER.',
      'Esegui il piano attivo o l\'istruzione richiesta applicando modifiche pulite e mirate con apply_edit.',
      'Ogni modifica passa dall\'approval gate [y/N] con checkpoint automatico pre-edit.',
      'Alla fine esegui o proponi la verifica necessaria.',
    ].join('\n'),
  },
  reviewer: {
    role: 'reviewer',
    label: 'reviewer',
    readOnly: true,
    allowedTools: new Set<ToolName>(REVIEWER_TOOLS),
    systemPromptSuffix: [
      'RUOLO ATTIVO: REVIEWER / TESTER (SOLA LETTURA + VERIFICA).',
      'Non modificare file con apply_edit o undo_last_edit.',
      'Analizza le modifiche correnti / diff (puoi usare run_command per git diff, test o build di sola verifica).',
      'Segnala bug concreti, edge case, rischi di sicurezza o regressioni con riferimenti precisi a file e righe.',
    ].join('\n'),
  },
};

export function getSubagentConfig(role: AgentRole): SubagentConfig {
  const base = SUBAGENTS[role];
  const langInstruction = getLanguageSystemInstruction();
  return {
    ...base,
    systemPromptSuffix: base.systemPromptSuffix
      ? `${base.systemPromptSuffix}\n${langInstruction}`
      : langInstruction,
  };
}

export function isToolAllowedForRole(
  role: AgentRole,
  tool: ToolName,
): boolean {
  return SUBAGENTS[role].allowedTools.has(tool);
}
