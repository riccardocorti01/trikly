import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { formatProjectContextPrompt } from '../core/context.js';
import {
  buildProviderInvocation,
  resolveCandidateProviders,
  routePrompt,
} from '../core/router.js';
import { isSensitiveFilePath, redactSecrets } from '../core/secrets.js';
import type { ProviderId, ProviderInfo, ProviderSelection } from '../core/types.js';
import type { EngineEventBus } from './events.js';
import type { RepoAnalysisResult } from './repo-analyzer.js';

export type WorkPlanStatus =
  | 'draft'
  | 'approved'
  | 'modified'
  | 'rejected'
  | 'invalid';

export type PlanTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'skipped';

export type PlanRiskSeverity = 'low' | 'medium' | 'high';

export interface PlanTask {
  id: string;
  title: string;
  description: string;
  dependencies: string[];
  files: string[];
  completionCriteria: string[];
  status: PlanTaskStatus;
}

export interface PlanRisk {
  description: string;
  severity: PlanRiskSeverity;
  mitigation?: string;
}

export interface WorkPlan {
  id: string;
  revision: number;
  userRequest: string;
  summary: string;
  tasks: PlanTask[];
  orderedTaskIds: string[];
  risks: PlanRisk[];
  ambiguities: string[];
  missingInformation: string[];
  verificationHints: string[];
  status: WorkPlanStatus;
  validationErrors: string[];
  provider: ProviderId | null;
  createdAt: string;
  updatedAt: string;
  rejectionReason?: string;
}

export interface WorkPlanModification {
  summary?: string;
  tasks?: Array<Omit<PlanTask, 'status'> & { status?: PlanTaskStatus }>;
  risks?: PlanRisk[];
  ambiguities?: string[];
  missingInformation?: string[];
  verificationHints?: string[];
}

export interface TaskValidationResult {
  valid: boolean;
  orderedTaskIds: string[];
  errors: string[];
}

export interface TaskPlannerPromptRunnerResult {
  ok: boolean;
  stdout: string;
  provider?: ProviderId | null;
  error?: string;
}

export type TaskPlannerPromptRunner = (
  prompt: string,
  options: { signal?: AbortSignal; enforceReadOnly: true },
) => Promise<TaskPlannerPromptRunnerResult>;

export interface CreateWorkPlanOptions {
  userRequest: string;
  analysis: RepoAnalysisResult;
  cwd: string;
  providers?: ProviderInfo[];
  selection?: ProviderSelection;
  allowFailover?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  events?: EngineEventBus;
  /**
   * Optional prompt runner for unit tests or custom read-only adapters.
   * When omitted, uses Trikly's authenticated CLI router with `enforceReadOnly: true`.
   */
  runPrompt?: TaskPlannerPromptRunner;
}

const VALID_SEVERITIES = new Set<PlanRiskSeverity>(['low', 'medium', 'high']);
const VALID_TASK_STATUSES = new Set<PlanTaskStatus>([
  'pending',
  'in_progress',
  'completed',
  'failed',
  'skipped',
]);

function sanitizeText(value: string): string {
  return redactSecrets(value.trim());
}

function isUnsafePlanFilePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return 'percorso file vuoto';
  }
  if (trimmed.includes('\0')) {
    return `percorso file non valido (${trimmed})`;
  }
  // Reject POSIX root, Windows drive paths, and UNC paths
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    return `percorso assoluto non consentito (${trimmed})`;
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    return `path traversal non consentito (${trimmed})`;
  }
  if (isSensitiveFilePath(normalized) || isSensitiveFilePath(trimmed)) {
    return `file sensibile protetto (${trimmed})`;
  }
  return null;
}

/**
 * Validates task schema, file paths, dependency integrity, and computes a
 * deterministic topological order using Kahn's algorithm.
 */
export function validateAndOrderPlanTasks(
  tasks: ReadonlyArray<PlanTask>,
): TaskValidationResult {
  const errors: string[] = [];
  const taskById = new Map<string, PlanTask>();

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]!;
    const id = typeof task.id === 'string' ? task.id.trim() : '';
    const label = id || `task[${i}]`;

    if (!id) {
      errors.push(`${label}: id mancante o vuoto.`);
      continue;
    }
    if (taskById.has(id)) {
      errors.push(`ID task duplicato: "${id}".`);
      continue;
    }
    taskById.set(id, task);

    if (!task.title || task.title.trim().length === 0) {
      errors.push(`${label}: title mancante o vuoto.`);
    }
    if (!task.description || task.description.trim().length === 0) {
      errors.push(`${label}: description mancante o vuota.`);
    }
    if (
      !Array.isArray(task.completionCriteria) ||
      task.completionCriteria.filter((c) => typeof c === 'string' && c.trim().length > 0).length === 0
    ) {
      errors.push(`${label}: completionCriteria deve contenere almeno un criterio.`);
    }
    if (Array.isArray(task.files)) {
      for (const file of task.files) {
        if (typeof file !== 'string') {
          errors.push(`${label}: elemento files non valido.`);
          continue;
        }
        const fileErr = isUnsafePlanFilePath(file);
        if (fileErr) {
          errors.push(`${label}: ${fileErr}.`);
        }
      }
    } else {
      errors.push(`${label}: files deve essere un array di stringhe.`);
    }
  }

  // Dependency validation + Kahn topological sort
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  const idList = Array.from(taskById.keys());

  for (const id of idList) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  for (const id of idList) {
    const task = taskById.get(id)!;
    const deps = Array.isArray(task.dependencies) ? task.dependencies : [];
    const seenDeps = new Set<string>();
    for (const rawDep of deps) {
      if (typeof rawDep !== 'string') {
        errors.push(`${id}: dipendenza non valida.`);
        continue;
      }
      const dep = rawDep.trim();
      if (!dep) continue;
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);

      if (dep === id) {
        errors.push(`${id}: auto-dipendenza non consentita.`);
        continue;
      }
      if (!taskById.has(dep)) {
        errors.push(`${id}: dipendenza inesistente "${dep}".`);
        continue;
      }
      adjacency.get(dep)!.push(id);
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
    }
  }

  // Deterministic order: preserve declaration order when multiple tasks are ready.
  const ready = idList.filter((id) => (inDegree.get(id) ?? 0) === 0);
  const orderedTaskIds: string[] = [];

  while (ready.length > 0) {
    const current = ready.shift()!;
    orderedTaskIds.push(current);
    for (const dependent of adjacency.get(current) ?? []) {
      const nextDegree = (inDegree.get(dependent) ?? 0) - 1;
      inDegree.set(dependent, nextDegree);
      if (nextDegree === 0) {
        ready.push(dependent);
      }
    }
  }

  if (orderedTaskIds.length !== idList.length) {
    const cyclicIds = idList.filter((id) => !orderedTaskIds.includes(id));
    errors.push(`Ciclo di dipendenze rilevato tra i task: ${cyclicIds.join(', ')}.`);
  }

  return {
    valid: errors.length === 0,
    orderedTaskIds: errors.length === 0 ? orderedTaskIds : [],
    errors: errors.map(sanitizeText),
  };
}

function extractJsonCandidate(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fencedRegex = /```(?:trikly-plan|json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(trimmed)) !== null) {
    const block = match[1]?.trim();
    if (block && block.startsWith('{') && block.endsWith('}')) {
      return block;
    }
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }

  return null;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(sanitizeText);
}

function normalizeRisks(value: unknown): PlanRisk[] {
  if (!Array.isArray(value)) return [];
  const risks: PlanRisk[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      risks.push({ description: sanitizeText(item), severity: 'medium' });
      continue;
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const description =
        typeof obj.description === 'string' ? sanitizeText(obj.description) : '';
      if (!description) continue;
      const severity =
        typeof obj.severity === 'string' &&
        VALID_SEVERITIES.has(obj.severity as PlanRiskSeverity)
          ? (obj.severity as PlanRiskSeverity)
          : 'medium';
      const mitigation =
        typeof obj.mitigation === 'string' && obj.mitigation.trim().length > 0
          ? sanitizeText(obj.mitigation)
          : undefined;
      risks.push({ description, severity, ...(mitigation ? { mitigation } : {}) });
    }
  }
  return risks;
}

function normalizeTasks(value: unknown): { tasks: PlanTask[]; parseErrors: string[] } {
  if (!Array.isArray(value)) {
    return { tasks: [], parseErrors: ['Il campo "tasks" deve essere un array.'] };
  }
  const tasks: PlanTask[] = [];
  const parseErrors: string[] = [];

  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      parseErrors.push(`task[${i}]: oggetto task non valido.`);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? sanitizeText(obj.id) : '';
    const title = typeof obj.title === 'string' ? sanitizeText(obj.title) : '';
    const description =
      typeof obj.description === 'string' ? sanitizeText(obj.description) : '';
    const dependencies = toStringArray(obj.dependencies);
    const files = toStringArray(obj.files);
    const completionCriteria = toStringArray(obj.completionCriteria);
    const status =
      typeof obj.status === 'string' &&
      VALID_TASK_STATUSES.has(obj.status as PlanTaskStatus)
        ? (obj.status as PlanTaskStatus)
        : 'pending';

    tasks.push({
      id,
      title,
      description,
      dependencies,
      files,
      completionCriteria,
      status,
    });
  }

  return { tasks, parseErrors };
}

function makeInvalidPlan(
  userRequest: string,
  provider: ProviderId | null,
  errors: string[],
  summary = 'Piano non valido.',
): WorkPlan {
  const now = new Date().toISOString();
  return {
    id: `plan-${randomUUID()}`,
    revision: 1,
    userRequest: sanitizeText(userRequest),
    summary: sanitizeText(summary),
    tasks: [],
    orderedTaskIds: [],
    risks: [],
    ambiguities: [],
    missingInformation: [],
    verificationHints: [],
    status: 'invalid',
    validationErrors: errors.map(sanitizeText),
    provider,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Parses and strictly validates a provider response into a typed WorkPlan.
 * Never throws on malformed responses: returns a WorkPlan with `status: 'invalid'`.
 */
export function parseWorkPlanResponse(
  rawText: string,
  userRequest: string,
  provider: ProviderId | null,
): WorkPlan {
  const jsonCandidate = extractJsonCandidate(rawText);
  if (!jsonCandidate) {
    return makeInvalidPlan(userRequest, provider, [
      'Risposta del planner priva di JSON strutturato valido.',
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonCandidate);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeInvalidPlan(userRequest, provider, [
      `JSON del piano non valido: ${msg}`,
    ]);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return makeInvalidPlan(userRequest, provider, [
      'La radice del piano deve essere un oggetto JSON.',
    ]);
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  const summary =
    typeof obj.summary === 'string' ? sanitizeText(obj.summary) : '';
  if (!summary) {
    errors.push('Il campo "summary" è obbligatorio e non può essere vuoto.');
  }

  const risks = normalizeRisks(obj.risks);
  const ambiguities = toStringArray(obj.ambiguities);
  const missingInformation = toStringArray(obj.missingInformation);
  const verificationHints = toStringArray(obj.verificationHints);

  const { tasks, parseErrors } = normalizeTasks(obj.tasks);
  errors.push(...parseErrors);

  if (
    tasks.length === 0 &&
    ambiguities.length === 0 &&
    missingInformation.length === 0
  ) {
    errors.push('Il piano non contiene alcun task.');
  }

  const validation = validateAndOrderPlanTasks(tasks);
  errors.push(...validation.errors);

  const now = new Date().toISOString();
  const isValid = errors.length === 0;

  return {
    id: `plan-${randomUUID()}`,
    revision: 1,
    userRequest: sanitizeText(userRequest),
    summary: summary || 'Piano incompleto.',
    tasks,
    orderedTaskIds: isValid ? validation.orderedTaskIds : [],
    risks,
    ambiguities,
    missingInformation,
    verificationHints,
    status: isValid ? 'draft' : 'invalid',
    validationErrors: errors.map(sanitizeText),
    provider,
    createdAt: now,
    updatedAt: now,
  };
}

export function buildPlannerPrompt(
  userRequest: string,
  analysis: RepoAnalysisResult,
): string {
  const projectContext = formatProjectContextPrompt(analysis, {
    maxChars: 3200,
  });

  return [
    'Sei il TaskPlanner nativo di Trikly. Opera ESCLUSIVAMENTE in sola lettura.',
    'Non modificare file e non eseguire comandi.',
    'Analizza la richiesta utente e il contesto del repository, poi restituisci SOLO un oggetto JSON valido (opzionalmente dentro ```json ... ```) con questo schema esatto:',
    '{',
    '  "summary": "Sintesi chiara del piano di lavoro",',
    '  "tasks": [',
    '    {',
    '      "id": "T1",',
    '      "title": "Titolo breve",',
    '      "description": "Cosa fare concretamente",',
    '      "dependencies": [],',
    '      "files": ["src/percorso/file.ts"],',
    '      "completionCriteria": ["Criterio verificabile"]',
    '    }',
    '  ],',
    '  "risks": [{ "description": "Rischio", "severity": "low|medium|high", "mitigation": "Come mitigarlo" }],',
    '  "ambiguities": ["Eventuali punti ambigui"],',
    '  "missingInformation": ["Eventuali informazioni mancanti"],',
    '  "verificationHints": ["typecheck", "test", "build"]',
    '}',
    'Regole:',
    '- Usa solo percorsi relativi al repository (mai percorsi assoluti, .. o file sensibili come .env).',
    '- Le dipendenze devono essere acicliche e riferirsi solo ad ID task esistenti.',
    '- Ogni task deve avere criteri di completamento verificabili.',
    '',
    projectContext,
    '',
    `Richiesta utente:\n${sanitizeText(userRequest)}`,
  ].join('\n');
}

export function formatWorkPlanForPrompt(plan: WorkPlan): string {
  const lines: string[] = [
    `Piano di lavoro (${plan.id}, rev ${plan.revision}, stato: ${plan.status}):`,
    `Obiettivo: ${plan.summary}`,
  ];

  const taskMap = new Map(plan.tasks.map((t) => [t.id, t]));
  const ordered =
    plan.orderedTaskIds.length > 0
      ? plan.orderedTaskIds.map((id) => taskMap.get(id)).filter((t): t is PlanTask => Boolean(t))
      : plan.tasks;

  if (ordered.length > 0) {
    lines.push('Task in ordine di esecuzione:');
    for (const task of ordered) {
      const deps = task.dependencies.length > 0 ? ` (dipende da: ${task.dependencies.join(', ')})` : '';
      const files = task.files.length > 0 ? ` [${task.files.join(', ')}]` : '';
      lines.push(`- ${task.id}: ${task.title}${deps}${files}`);
      lines.push(`  ${task.description}`);
      lines.push(`  Criteri: ${task.completionCriteria.join('; ')}`);
    }
  }

  if (plan.risks.length > 0) {
    lines.push('Rischi:');
    for (const r of plan.risks) {
      lines.push(`- [${r.severity}] ${r.description}${r.mitigation ? ` (mitigazione: ${r.mitigation})` : ''}`);
    }
  }

  if (plan.ambiguities.length > 0) {
    lines.push(`Ambiguità: ${plan.ambiguities.join('; ')}`);
  }

  if (plan.missingInformation.length > 0) {
    lines.push(`Informazioni mancanti: ${plan.missingInformation.join('; ')}`);
  }

  return lines.join('\n');
}

export function formatWorkPlanSummary(plan: WorkPlan): string {
  const parts = [
    `WorkPlan ${plan.id} rev.${plan.revision} [${plan.status}] — ${plan.tasks.length} task`,
  ];
  if (plan.orderedTaskIds.length > 0) {
    parts.push(`Ordine: ${plan.orderedTaskIds.join(' -> ')}`);
  }
  if (plan.risks.length > 0) {
    parts.push(`Rischi: ${plan.risks.length}`);
  }
  if (plan.ambiguities.length > 0) {
    parts.push(`Ambiguità: ${plan.ambiguities.length}`);
  }
  if (plan.missingInformation.length > 0) {
    parts.push(`Info mancanti: ${plan.missingInformation.length}`);
  }
  if (plan.validationErrors.length > 0) {
    parts.push(`Errori: ${plan.validationErrors.join(' | ')}`);
  }
  return parts.join('\n');
}

/**
 * Read-only native task planner for Trikly.
 * Uses authenticated local CLI providers (`agy`, `claude`, `codex`) with
 * mandatory `enforceReadOnly: true` and zero filesystem write capabilities.
 */
export class TaskPlanner {
  public async createPlan(options: CreateWorkPlanOptions): Promise<WorkPlan> {
    const { userRequest, analysis, cwd, signal, events } = options;
    const trimmedRequest = userRequest.trim();

    if (!trimmedRequest) {
      const invalid = makeInvalidPlan('', null, [
        'Richiesta utente vuota: impossibile generare un piano.',
      ]);
      events?.emit('plan:created', {
        planId: invalid.id,
        taskCount: 0,
        valid: false,
        riskCount: 0,
      });
      events?.emit('plan:invalid', {
        planId: invalid.id,
        errors: invalid.validationErrors,
      });
      return invalid;
    }

    if (signal?.aborted) {
      const cancelled = makeInvalidPlan(
        trimmedRequest,
        null,
        ['Pianificazione annullata tramite AbortSignal.'],
        'Pianificazione annullata.',
      );
      events?.emit('plan:invalid', {
        planId: cancelled.id,
        errors: cancelled.validationErrors,
      });
      return cancelled;
    }

    events?.emit('plan:started', { userRequest: sanitizeText(trimmedRequest) });

    const prompt = buildPlannerPrompt(trimmedRequest, analysis);

    let responseText = '';
    let usedProvider: ProviderId | null = null;

    if (options.runPrompt) {
      try {
        const res = await options.runPrompt(prompt, {
          signal,
          enforceReadOnly: true,
        });
        usedProvider = res.provider ?? null;
        if (!res.ok) {
          const invalid = makeInvalidPlan(trimmedRequest, usedProvider, [
            res.error ?? 'Errore durante la generazione del piano.',
          ]);
          events?.emit('plan:created', {
            planId: invalid.id,
            taskCount: 0,
            valid: false,
            riskCount: 0,
          });
          events?.emit('plan:invalid', {
            planId: invalid.id,
            errors: invalid.validationErrors,
          });
          return invalid;
        }
        responseText = res.stdout;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const invalid = makeInvalidPlan(trimmedRequest, usedProvider, [
          `Errore runner planner: ${msg}`,
        ]);
        events?.emit('plan:invalid', {
          planId: invalid.id,
          errors: invalid.validationErrors,
        });
        return invalid;
      }
    } else {
      const providers = options.providers ?? [];
      const selection = options.selection ?? 'auto';
      const allowFailover = options.allowFailover ?? true;
      const candidates = resolveCandidateProviders(
        providers,
        selection,
        allowFailover,
      );

      if (candidates.length === 0) {
        const invalid = makeInvalidPlan(trimmedRequest, null, [
          'Nessun provider CLI disponibile per la pianificazione (verifica agy, claude o codex).',
        ]);
        events?.emit('plan:created', {
          planId: invalid.id,
          taskCount: 0,
          valid: false,
          riskCount: 0,
        });
        events?.emit('plan:invalid', {
          planId: invalid.id,
          errors: invalid.validationErrors,
        });
        return invalid;
      }

      // Enforce native read-only guarantees before invoking any CLI provider.
      const unguarded: string[] = [];
      for (const candidate of candidates) {
        const probe = buildProviderInvocation(candidate, 'probe', {
          enforceReadOnly: true,
        });
        if (!probe.readOnlyEnforced) {
          unguarded.push(candidate.id);
        }
      }
      if (unguarded.length > 0) {
        const invalid = makeInvalidPlan(trimmedRequest, null, [
          `Pianificazione bloccata: sola lettura non garantita per ${unguarded.join(', ')} (verifica eventuali override TRIKLY_*_ARGS).`,
        ]);
        events?.emit('plan:created', {
          planId: invalid.id,
          taskCount: 0,
          valid: false,
          riskCount: 0,
        });
        events?.emit('plan:invalid', {
          planId: invalid.id,
          errors: invalid.validationErrors,
        });
        return invalid;
      }

      const routeRes = await routePrompt({
        providers,
        selection,
        prompt,
        cwd,
        signal,
        timeoutMs: options.timeoutMs,
        allowFailover,
        enforceReadOnly: true,
      });

      usedProvider = routeRes.provider;
      if (!routeRes.ok) {
        const invalid = makeInvalidPlan(trimmedRequest, usedProvider, [
          routeRes.error ?? 'Provider fallito durante la generazione del piano.',
        ]);
        events?.emit('plan:created', {
          planId: invalid.id,
          taskCount: 0,
          valid: false,
          riskCount: 0,
        });
        events?.emit('plan:invalid', {
          planId: invalid.id,
          errors: invalid.validationErrors,
        });
        return invalid;
      }
      responseText = routeRes.stdout;
    }

    const plan = parseWorkPlanResponse(responseText, trimmedRequest, usedProvider);
    const isValid = plan.status !== 'invalid';

    events?.emit('plan:created', {
      planId: plan.id,
      taskCount: plan.tasks.length,
      valid: isValid,
      riskCount: plan.risks.length,
    });
    if (!isValid) {
      events?.emit('plan:invalid', {
        planId: plan.id,
        errors: plan.validationErrors,
      });
    }

    return plan;
  }

  public approvePlan(plan: WorkPlan, events?: EngineEventBus): WorkPlan {
    if (plan.status !== 'draft' && plan.status !== 'modified') {
      throw new Error(
        `Impossibile approvare il piano "${plan.id}" nello stato "${plan.status}".`,
      );
    }
    if (plan.validationErrors.length > 0) {
      throw new Error(
        `Impossibile approvare il piano "${plan.id}": contiene errori di validazione (${plan.validationErrors.join('; ')}).`,
      );
    }
    if (plan.tasks.length === 0) {
      throw new Error(
        `Impossibile approvare il piano "${plan.id}": nessun task eseguibile presente.`,
      );
    }

    const approved: WorkPlan = {
      ...plan,
      status: 'approved',
      updatedAt: new Date().toISOString(),
    };
    events?.emit('plan:approved', {
      planId: approved.id,
      revision: approved.revision,
    });
    return approved;
  }

  public rejectPlan(
    plan: WorkPlan,
    reason?: string,
    events?: EngineEventBus,
  ): WorkPlan {
    const safeReason = reason ? sanitizeText(reason) : undefined;
    const rejected: WorkPlan = {
      ...plan,
      status: 'rejected',
      rejectionReason: safeReason,
      updatedAt: new Date().toISOString(),
    };
    events?.emit('plan:rejected', {
      planId: rejected.id,
      reason: safeReason,
    });
    return rejected;
  }

  public modifyPlan(
    plan: WorkPlan,
    modification: WorkPlanModification,
    events?: EngineEventBus,
  ): WorkPlan {
    const nextSummary =
      modification.summary !== undefined
        ? sanitizeText(modification.summary)
        : plan.summary;

    const nextTasks: PlanTask[] =
      modification.tasks !== undefined
        ? modification.tasks.map((t) => ({
            id: sanitizeText(t.id),
            title: sanitizeText(t.title),
            description: sanitizeText(t.description),
            dependencies: t.dependencies.map(sanitizeText),
            files: t.files.map(sanitizeText),
            completionCriteria: t.completionCriteria.map(sanitizeText),
            status: t.status ?? 'pending',
          }))
        : plan.tasks;

    const errors: string[] = [];
    if (!nextSummary) {
      errors.push('Il campo "summary" non può essere vuoto.');
    }

    const nextAmbiguities =
      modification.ambiguities !== undefined
        ? modification.ambiguities.map(sanitizeText)
        : plan.ambiguities;
    const nextMissingInfo =
      modification.missingInformation !== undefined
        ? modification.missingInformation.map(sanitizeText)
        : plan.missingInformation;

    if (
      nextTasks.length === 0 &&
      nextAmbiguities.length === 0 &&
      nextMissingInfo.length === 0
    ) {
      errors.push('Il piano modificato non contiene alcun task.');
    }

    const validation = validateAndOrderPlanTasks(nextTasks);
    errors.push(...validation.errors);

    const isValid = errors.length === 0;
    const modified: WorkPlan = {
      ...plan,
      revision: plan.revision + 1,
      summary: nextSummary,
      tasks: nextTasks,
      orderedTaskIds: isValid ? validation.orderedTaskIds : [],
      risks:
        modification.risks !== undefined
          ? normalizeRisks(modification.risks)
          : plan.risks,
      ambiguities: nextAmbiguities,
      missingInformation: nextMissingInfo,
      verificationHints:
        modification.verificationHints !== undefined
          ? modification.verificationHints.map(sanitizeText)
          : plan.verificationHints,
      status: isValid ? 'modified' : 'invalid',
      validationErrors: errors,
      updatedAt: new Date().toISOString(),
      rejectionReason: undefined,
    };

    events?.emit('plan:modified', {
      planId: modified.id,
      revision: modified.revision,
      valid: isValid,
    });
    if (!isValid) {
      events?.emit('plan:invalid', {
        planId: modified.id,
        errors: modified.validationErrors,
      });
    }
    return modified;
  }
}

export const defaultTaskPlanner = new TaskPlanner();
