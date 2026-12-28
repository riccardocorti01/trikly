import { useEffect, useState } from 'react';
import chalk from 'chalk';
import { Box, Text } from 'ink';
import type { LiveActivity } from '../core/types.js';

export type MascotMood =
  | 'idle'
  | 'thinking'
  | 'approval'
  | 'error'
  | 'success';

export interface MascotProps {
  mood: MascotMood;
  variant?: 'full' | 'compact' | 'glyph';
  activity?: LiveActivity;
}

const GLYPH_FRAMES: Record<LiveActivity, { frames: readonly string[]; color: string }> = {
  thinking: { frames: ['◐', '◓', '◑', '◒'], color: '#c084fc' },
  reading: { frames: ['◧', '◨', '◩', '◪'], color: '#a855f7' },
  editing: { frames: ['▖', '▘', '▝', '▗'], color: '#f472b6' },
  testing: { frames: ['◈', '◉', '◎', '◉'], color: '#facc15' },
  approval: { frames: ['◈', '◇'], color: '#facc15' },
  success: { frames: ['✦'], color: '#16a34a' },
  error: { frames: ['×'], color: '#dc2626' },
};

const PIXEL_COLORS: Record<string, string> = {
  O: '#4c1d95', // crisp dark purple outline
  P: '#c084fc', // uniform rich-pastel lilac head
  D: '#9333ea', // deeper purple underside & tentacles
  W: '#ffffff', // crisp eye catchlight
  H: '#f3e8ff', // single micro-highlight on upper-left dome
  E: '#1e1b4b', // dark kawaii eyes
  C: '#f472b6', // soft pink cheeks
  R: '#ec4899', // rosier cheeks for success
  U: '#3b0764', // simple center smile
  Y: '#facc15', // yellow starfish
  G: '#fde047', // bright gold starfish core
  X: '#a16207', // dimmed starfish for error
};

interface OverlayGlyph {
  col: number;
  row: number; // terminal row (0..6)
  char: string;
  color: string;
}

function renderPixelGrid(
  rows: readonly string[],
  overlays: readonly OverlayGlyph[],
  paletteOverrides?: Record<string, string>,
): string[] {
  const height = rows.length;
  const width = rows[0]?.length ?? 19;
  const terminalRows = Math.ceil(height / 2);

  const overlayMap = new Map<string, OverlayGlyph>();
  for (const glyph of overlays) {
    overlayMap.set(`${glyph.row}:${glyph.col}`, glyph);
  }

  const getColor = (code: string | undefined): string | null => {
    if (!code || code === '.' || code === ' ') return null;
    if (paletteOverrides && paletteOverrides[code]) {
      return paletteOverrides[code];
    }
    return PIXEL_COLORS[code] ?? null;
  };

  const out: string[] = [];
  for (let tr = 0; tr < terminalRows; tr++) {
    const topRow = rows[tr * 2] ?? '';
    const botRow = rows[tr * 2 + 1] ?? '';
    let line = '';

    for (let c = 0; c < width; c++) {
      const topColor = getColor(topRow[c]);
      const botColor = getColor(botRow[c]);

      if (!topColor && !botColor) {
        const glyph = overlayMap.get(`${tr}:${c}`);
        line += glyph ? chalk.hex(glyph.color)(glyph.char) : ' ';
      } else if (topColor && !botColor) {
        line += chalk.hex(topColor)('▀');
      } else if (!topColor && botColor) {
        line += chalk.hex(botColor)('▄');
      } else if (topColor && botColor && topColor === botColor) {
        line += chalk.hex(topColor)('█');
      } else if (topColor && botColor) {
        line += chalk.hex(topColor).bgHex(botColor)('▀');
      }
    }

    out.push(line);
  }

  return out;
}

// Symmetrical 19x14 pixel grid (7 terminal rows):
// cols 0..13 = round balanced purple dome (width 14)
// cols 14..15 = clean transparent gap (width 2)
// cols 16..18 = detached yellow-gold starfish (width 3)
const HEAD_TOP = [
  '...OOOOOOOO........', // 0
  '.OOPPPPPPPPOO......', // 1
  '.OPHPPPPPPPPO......', // 2  (1 micro-highlight pixel at col 3)
  'OPPPPPPPPPPPPO.....', // 3
] as const;

function buildHeadRows(
  mood: MascotMood,
  blinking: boolean,
  eyePhase: number,
  starUp: boolean,
): readonly string[] {
  const cheek = mood === 'success' ? 'R' : 'C';

  // Eyes occupy cols 3-4 and 9-10 (exact 14-col symmetric head)
  let eyeRow4 = 'OPPWEPPPPWEPPO';
  let eyeRow5 = 'OPPEEPPPPEEPPO';

  if (mood === 'idle') {
    if (blinking) {
      eyeRow4 = 'OPPPPPPPPPPPPO';
      eyeRow5 = 'OPPEEPPPPEEPPO';
    }
  } else if (mood === 'thinking') {
    const seq: Array<[string, string]> = [
      ['OPWEPPPPWEPPPO', 'OPEEPPPPEEPPPO'],
      ['OPPWEPPPPWEPPO', 'OPPEEPPPPEEPPO'],
      ['OPPPWEPPPPWEPO', 'OPPPEEPPPPEEPO'],
      ['OPPWEPPPPWEPPO', 'OPPEEPPPPEEPPO'],
    ];
    const pair = seq[eyePhase % seq.length];
    if (pair) {
      eyeRow4 = pair[0];
      eyeRow5 = pair[1];
    }
  } else if (mood === 'approval') {
    eyeRow4 = 'OPPWWPPPPWWPPO';
    eyeRow5 = 'OPPWEPPPPWEPPO';
  } else if (mood === 'success') {
    eyeRow4 = 'OPPEEPPPPEEPPO';
    eyeRow5 = `OP${cheek}${cheek}PPPPPP${cheek}${cheek}PO`;
  } else if (mood === 'error') {
    eyeRow4 = 'OPPEPPPPPPPEPO';
    eyeRow5 = 'OPPPEPPPPPEPPO';
  }

  // Detached yellow starfish at cols 16..18 (2-col gap at 14..15)
  const star4 = mood === 'error' ? '...' : starUp ? '.Y.' : '...';
  const star5 = mood === 'error' ? '...' : starUp ? 'YGY' : '.Y.';
  const star6 = mood === 'error' ? '.X.' : starUp ? '.Y.' : 'YGY';
  const star7 = mood === 'error' ? 'XXX' : starUp ? '...' : '.Y.';
  const star8 = mood === 'error' ? '.X.' : '...';

  const row6 =
    mood === 'error'
      ? `O${cheek}${cheek}PPPPPPPP${cheek}${cheek}O`
      : `O${cheek}${cheek}PPPUUPPP${cheek}${cheek}O`;

  const row7 = '.ODDDDDDDDDDO.';
  const row8 = '..OOOOOOOOOO..';

  return [
    ...HEAD_TOP,
    `${eyeRow4}..${star4}`,
    `${eyeRow5}..${star5}`,
    `${row6}..${star6}`,
    `${row7}..${star7}`,
    `${row8}..${star8}`,
  ];
}

// Short, tidy, mirror-symmetric tentacles (rows 9..13, 19 chars each)
const TENTACLES_A = [
  '.DD.DD..DD.DD......', // 9
  'DD..DD..DD..DD.....', // 10
  '.D...D..D...D......', // 11
  '...................', // 12
  '...................', // 13
] as const;

const TENTACLES_B = [
  '.DD.DD..DD.DD......', // 9
  '.DD.DD..DD.DD......', // 10
  'D...D....D...D.....', // 11
  '...................', // 12
  '...................', // 13
] as const;

const TENTACLES_HOLD = [
  '.DD.DD..DD.DD......', // 9
  '.DD.DD..DD.DD......', // 10
  '.D...D..D...D......', // 11
  '...................', // 12
  '...................', // 13
] as const;

const TENTACLES_ERROR = [
  '.DD.DD..DD.DD......', // 9
  '.D...D..D...D......', // 10
  '...................', // 11
  '...................', // 12
  '...................', // 13
] as const;

export function Mascot({ mood, variant = 'full', activity }: MascotProps) {
  const [tick, setTick] = useState(0);
  const [blinking, setBlinking] = useState(false);
  const [shakeStep, setShakeStep] = useState(0);

  // Fast micro-glyph animation loop
  useEffect(() => {
    if (variant !== 'glyph') return;
    const timer = setInterval(() => {
      setTick((prev) => (prev + 1) % 8);
    }, 130);
    return () => clearInterval(timer);
  }, [variant]);

  // Idle gentle sway
  useEffect(() => {
    if (mood !== 'idle') return;
    const timer = setInterval(() => {
      setTick((prev) => (prev + 1) % 4);
    }, 650);
    return () => clearInterval(timer);
  }, [mood]);

  // Idle synchronized 2-eye blink every ~3.5s
  useEffect(() => {
    if (mood !== 'idle') {
      setBlinking(false);
      return;
    }
    let blinkTimeout: NodeJS.Timeout | undefined;
    const interval = setInterval(() => {
      setBlinking(true);
      blinkTimeout = setTimeout(() => {
        setBlinking(false);
      }, 180);
    }, 3500);
    return () => {
      clearInterval(interval);
      if (blinkTimeout) clearTimeout(blinkTimeout);
    };
  }, [mood]);

  // Thinking animation
  useEffect(() => {
    if (mood !== 'thinking') return;
    const timer = setInterval(() => {
      setTick((prev) => (prev + 1) % 8);
    }, 170);
    return () => clearInterval(timer);
  }, [mood]);

  // Approval gentle pulse
  useEffect(() => {
    if (mood !== 'approval') return;
    const timer = setInterval(() => {
      setTick((prev) => (prev + 1) % 2);
    }, 600);
    return () => clearInterval(timer);
  }, [mood]);

  // Success bouncy jump
  useEffect(() => {
    if (mood !== 'success') return;
    const timer = setInterval(() => {
      setTick((prev) => (prev + 1) % 2);
    }, 220);
    return () => clearInterval(timer);
  }, [mood]);

  // Error short horizontal shake on entry
  useEffect(() => {
    if (mood !== 'error') {
      setShakeStep(0);
      return;
    }
    let step = 0;
    setShakeStep(1);
    const timer = setInterval(() => {
      step += 1;
      if (step >= 6) {
        setShakeStep(0);
        clearInterval(timer);
      } else {
        setShakeStep(step % 2 === 1 ? 1 : 0);
      }
    }, 80);
    return () => clearInterval(timer);
  }, [mood]);

  if (variant === 'glyph') {
    const resolvedActivity: LiveActivity =
      activity ??
      (mood === 'approval'
        ? 'approval'
        : mood === 'error'
          ? 'error'
          : mood === 'success'
            ? 'success'
            : 'thinking');
    const spec = GLYPH_FRAMES[resolvedActivity];
    const ch = spec.frames[tick % spec.frames.length] ?? '◐';
    return (
      <Text color={spec.color} bold>
        {ch}
      </Text>
    );
  }

  if (variant === 'compact') {
    let body = '~(◕‿◕)~';
    let star: string | null = '✦';
    let bodyColor = '#a855f7';
    let starColor = '#facc15';

    switch (mood) {
      case 'idle':
        body = blinking
          ? '~(-‿-)~'
          : tick % 2 === 0
            ? '~(◕‿◕)~'
            : '≈(◕‿◕)≈';
        bodyColor = '#a855f7';
        break;
      case 'thinking': {
        const frames = ['~(◐_◑)~', '≈(◑_◐)≈', '~(◕_◕)~', '≈(◔_◔)≈'];
        body = frames[tick % frames.length] ?? '~(◐_◑)~';
        bodyColor = '#9333ea';
        star = tick % 2 === 0 ? '✦' : '✧';
        break;
      }
      case 'approval':
        body = tick % 2 === 0 ? '~(◉_◉)~' : '~(⊙_⊙)~';
        bodyColor = '#d97706';
        starColor = '#facc15';
        break;
      case 'success':
        body = tick % 2 === 0 ? '~(^‿^)~' : '≈(^‿^)≈';
        bodyColor = '#16a34a';
        star = '✦';
        starColor = '#fde047';
        break;
      case 'error':
        body = shakeStep === 1 ? ' ~(×_×)~' : '~(×_×)~';
        bodyColor = '#dc2626';
        star = null;
        break;
    }

    return (
      <Text>
        <Text color={bodyColor} bold>
          {body}
        </Text>
        {star ? <Text color={starColor}>{star}</Text> : null}
      </Text>
    );
  }

  const starUp =
    mood === 'approval' ? true : mood === 'error' ? false : tick % 2 === 0;
  const headRows = buildHeadRows(mood, blinking, tick, starUp);

  let tentacleRows: readonly string[] = TENTACLES_A;
  if (mood === 'idle' || mood === 'thinking') {
    tentacleRows = tick % 2 === 0 ? TENTACLES_A : TENTACLES_B;
  } else if (mood === 'approval') {
    tentacleRows = TENTACLES_HOLD;
  } else if (mood === 'success') {
    tentacleRows = tick % 2 === 0 ? TENTACLES_B : TENTACLES_A;
  } else if (mood === 'error') {
    tentacleRows = TENTACLES_ERROR;
  }

  // Subtle side overlays in transparent cells
  const overlays: OverlayGlyph[] = [];
  if (mood === 'idle') {
    overlays.push({
      col: 17,
      row: tick % 2 === 0 ? 1 : 0,
      char: '°',
      color: '#c084fc',
    });
  } else if (mood === 'thinking') {
    overlays.push({
      col: 17,
      row: tick % 2 === 0 ? 0 : 1,
      char: '✦',
      color: '#facc15',
    });
  } else if (mood === 'approval') {
    overlays.push({ col: 17, row: 1, char: '?', color: '#facc15' });
  } else if (mood === 'success') {
    overlays.push({ col: 17, row: 0, char: '✦', color: '#fde047' });
  } else if (mood === 'error') {
    overlays.push({ col: 17, row: 1, char: '!', color: '#dc2626' });
  }

  const overrides: Record<string, string> | undefined =
    mood === 'error'
      ? { E: '#dc2626' }
      : mood === 'success'
        ? { Y: '#fde047', G: '#ffffff' }
        : undefined;

  const renderedLines = renderPixelGrid(
    [...headRows, ...tentacleRows],
    overlays,
    overrides,
  );

  const padLeft = mood === 'error' ? shakeStep : 0;
  const lifted =
    (mood === 'idle' && tick % 2 === 1) || (mood === 'success' && tick % 2 === 1);

  return (
    <Box flexDirection="column" paddingLeft={padLeft} minWidth={20}>
      {!lifted ? <Text>{' '}</Text> : null}
      {renderedLines.map((line, idx) => (
        <Text key={idx}>{line}</Text>
      ))}
      {lifted ? <Text>{' '}</Text> : null}
    </Box>
  );
}
