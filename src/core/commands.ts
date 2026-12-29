import { t, type TranslationKey } from './i18n.js';

export interface SlashCommandDef {
  name: string;
  args?: string;
  description: string;
}

interface SlashCommandSpec {
  name: string;
  args?: string;
  descriptionKey: TranslationKey;
}

const SLASH_COMMAND_SPECS: readonly SlashCommandSpec[] = [
  { name: '/init', descriptionKey: 'cmd.init' },
  { name: '/doctor', descriptionKey: 'cmd.doctor' },
  { name: '/providers', descriptionKey: 'cmd.providers' },
  { name: '/use', args: '<agy|claude|codex|auto>', descriptionKey: 'cmd.use' },
  { name: '/language', args: '[en|it|fr|de|zh]', descriptionKey: 'cmd.language' },
  { name: '/permissions', args: '[manual|acceptEdits|plan|auto]', descriptionKey: 'cmd.permissions' },
  { name: '/hooks', descriptionKey: 'cmd.hooks' },
  { name: '/trust', args: '[grant|revoke|status]', descriptionKey: 'cmd.trust' },
  { name: '/handoff', args: '<provider> [note]', descriptionKey: 'cmd.handoff' },
  { name: '/plan', args: '<goal>', descriptionKey: 'cmd.plan' },
  { name: '/workflow', args: '<goal>', descriptionKey: 'cmd.workflow' },
  { name: '/verify', args: '[typecheck|test|build|lint]', descriptionKey: 'cmd.verify' },
  { name: '/code', args: '[instruction]', descriptionKey: 'cmd.code' },
  { name: '/review', args: '[note]', descriptionKey: 'cmd.review' },
  { name: '/arena', args: '<task|pick>', descriptionKey: 'cmd.arena' },
  { name: '/sandbox', args: '<task|list|apply|drop>', descriptionKey: 'cmd.sandbox' },
  { name: '/context', args: '[clear]', descriptionKey: 'cmd.context' },
  { name: '/fix', args: '[command]', descriptionKey: 'cmd.fix' },
  { name: '/diff', descriptionKey: 'cmd.diff' },
  { name: '/commit', descriptionKey: 'cmd.commit' },
  { name: '/checkpoints', descriptionKey: 'cmd.checkpoints' },
  { name: '/trace', descriptionKey: 'cmd.trace' },
  { name: '/undo', args: '[id]', descriptionKey: 'cmd.undo' },
  { name: '/skill', args: '<list|use|off|add>', descriptionKey: 'cmd.skill' },
  { name: '/new', descriptionKey: 'cmd.new' },
  { name: '/compact', descriptionKey: 'cmd.compact' },
  { name: '/resume', args: '[id]', descriptionKey: 'cmd.resume' },
  { name: '/clear', descriptionKey: 'cmd.clear' },
  { name: '/help', descriptionKey: 'cmd.help' },
  { name: '/exit', descriptionKey: 'cmd.exit' },
];

export function getSlashCommands(): SlashCommandDef[] {
  return SLASH_COMMAND_SPECS.map((spec) => ({
    name: spec.name,
    args: spec.args,
    description: t(spec.descriptionKey),
  }));
}

export function filterSlashCommands(
  input: string,
  limit = 6,
): SlashCommandDef[] {
  if (!input.startsWith('/') || input.includes(' ')) {
    return [];
  }

  const query = input.toLowerCase();
  const commands = getSlashCommands();
  const prefixMatches: SlashCommandDef[] = [];
  const substringMatches: SlashCommandDef[] = [];

  for (const cmd of commands) {
    const lowerName = cmd.name.toLowerCase();
    if (lowerName.startsWith(query)) {
      prefixMatches.push(cmd);
    } else if (lowerName.includes(query.slice(1))) {
      substringMatches.push(cmd);
    }
  }

  return [...prefixMatches, ...substringMatches].slice(0, limit);
}

export function formatHelpText(): string {
  const rows = getSlashCommands().map((cmd) => {
    const full = cmd.args ? `${cmd.name} ${cmd.args}` : cmd.name;
    return `  ${full.padEnd(34)} ${cmd.description}`;
  });
  rows.push(`  ${'Ctrl+C'.padEnd(34)} ${t('help.ctrlC')}`);
  return [t('help.title'), ...rows].join('\n');
}
