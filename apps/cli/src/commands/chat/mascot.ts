export type MascotExpression =
  | "friendly"
  | "happy"
  | "wink"
  | "thinking"
  | "blink"
  | "excited"
  | "surprised"
  | "focused"
  | "oops";

export interface MascotSpan {
  readonly text: string;
  readonly fg?: string | undefined;
  readonly bg?: string | undefined;
}

export const launchMascotExpressions: ReadonlyArray<MascotExpression> = [
  "friendly",
  "happy",
  "wink",
  "thinking",
  "blink",
  "excited",
  "surprised",
  "focused",
];

export const mascotWidth = 21;

type Rgb = readonly [number, number, number];

// R, S and M are the apricot, slate and sand edges of the mascot, face and mug.
const baseRows: ReadonlyArray<string> = [
  ".............RRR.....",
  ".........RRRRAAAR....",
  "...RRRRRRAAAAAAAR....",
  "..RAOAOAASSSSSSAR....",
  "...RAOASSNNNNNNSAR...",
  "...ROAOSNNNNNNNSARR.R",
  ".RR.RAASNNNNNNNSARRHR",
  "RAAR.RASNNNNNNNSARHHR",
  "RA.R.RASSSSSSSSAARHR.",
  "RA....RRAAAAAAAARRR..",
  ".RRAAAARRAAAAAAR.....",
  "..MMMMMMMMMMMMMMMMM..",
  "..MCCCCCCCCCCCCCCCM..",
  "...MCCCCCCCCCCCCCM...",
  "....MCCCCCCCCCCCM....",
  "......MMMMMMMMM......",
];

type FaceOverlay = readonly [string, string, string, string, string, string];

const faceOverlays: Readonly<Record<MascotExpression, FaceOverlay>> = {
  friendly: ["..........", ".......EE.", ".EE....EE.", ".EE.......", "....EE....", ".........."],
  happy: ["..........", ".......E..", "..E...E.E.", ".E.E.....B", "B...EE....", ".........."],
  wink: ["..........", "........E.", ".EE....E..", ".EE.....E.", "....EE....", ".........."],
  thinking: ["..........", "...EE..EE.", "...EE..EE.", "..........", ".....EE...", ".........."],
  blink: ["..........", "..........", "......EEE.", ".EEE......", "....EE....", ".........."],
  excited: ["..........", "..E....E..", ".EEE..EEE.", "..E....E..", "....EE....", ".........."],
  surprised: ["..........", ".EE....EE.", ".EE....EE.", "....EE....", "....EE....", ".........."],
  focused: ["..........", "......DDD.", ".DDD..EEE.", ".EEE......", "....EE....", ".........."],
  oops: ["..........", ".E.E..E.E.", "..E....E..", ".E.E..E.E.", "....EE....", ".........."],
};

const clampChannel = (value: number) => Math.max(0, Math.min(255, Math.round(value)));

const lerpRgb = (from: Rgb, to: Rgb, ratio: number): Rgb => [
  clampChannel(from[0] + (to[0] - from[0]) * ratio),
  clampChannel(from[1] + (to[1] - from[1]) * ratio),
  clampChannel(from[2] + (to[2] - from[2]) * ratio),
];

const apricotHighlight: Rgb = [255, 204, 168];
const apricotBrand: Rgb = [255, 180, 138];
const apricotShadow: Rgb = [238, 150, 112];
const handHighlight: Rgb = [255, 194, 155];
const handShadow: Rgb = [239, 152, 114];
const navyHighlight: Rgb = [35, 50, 80];
const navyShadow: Rgb = [22, 32, 54];
const apricotOutline: Rgb = [220, 150, 116];
const slateOutline: Rgb = [52, 65, 88];
const sandOutline: Rgb = [221, 201, 175];
const navyOutline: Rgb = [25, 36, 58];
const creamHighlight: Rgb = [255, 246, 232];
const creamShadow: Rgb = [235, 216, 190];
const eyeApricot: Rgb = [255, 201, 164];
const blushCoral: Rgb = [244, 125, 139];
const lidApricot: Rgb = [201, 133, 102];

const pixelColor = (
  code: string,
  column: number,
  row: number,
  width: number,
  height: number,
): Rgb | null => {
  const nx = width > 1 ? column / (width - 1) : 0;
  const ny = height > 1 ? row / (height - 1) : 0;

  if (code === "A") {
    const ratio = Math.max(0, Math.min(1, ny * 0.8 + nx * 0.2));

    return ratio < 0.45
      ? lerpRgb(apricotHighlight, apricotBrand, ratio / 0.45)
      : lerpRgb(apricotBrand, apricotShadow, (ratio - 0.45) / 0.55);
  }

  if (code === "H") {
    return lerpRgb(handHighlight, handShadow, Math.max(0, Math.min(1, ny)));
  }

  if (code === "E") {
    return eyeApricot;
  }

  if (code === "B") {
    return blushCoral;
  }

  if (code === "D") {
    return lidApricot;
  }

  if (code === "N") {
    const ratio = Math.max(0, Math.min(1, ny * 0.85 + nx * 0.15));

    return lerpRgb(navyHighlight, navyShadow, ratio);
  }

  if (code === "R") {
    return apricotOutline;
  }

  if (code === "S") {
    return slateOutline;
  }

  if (code === "M") {
    return sandOutline;
  }

  if (code === "O") {
    return navyOutline;
  }

  if (code === "C") {
    const ratio = Math.max(0, Math.min(1, (ny - 0.62) / 0.38));

    return lerpRgb(creamHighlight, creamShadow, ratio);
  }

  return null;
};

const rgbHex = (rgb: Rgb) =>
  `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;

const sameColor = (first: Rgb | null, second: Rgb | null) =>
  first !== null &&
  second !== null &&
  first[0] === second[0] &&
  first[1] === second[1] &&
  first[2] === second[2];

const composeRows = (expression: MascotExpression): Array<string> => {
  const rows = [...baseRows];

  for (const [index, faceRow] of faceOverlays[expression].entries()) {
    const rowIndex = 3 + index;
    const baseRow = rows[rowIndex];

    if (baseRow === undefined) {
      continue;
    }

    const cells = baseRow.split("");

    for (let column = 0; column < faceRow.length; column++) {
      const code = faceRow[column];

      if (code !== undefined && code !== ".") {
        cells[7 + column] = code;
      }
    }

    rows[rowIndex] = cells.join("");
  }

  return rows;
};

export const pickMascotExpression = (random: () => number = Math.random): MascotExpression => {
  const index = Math.min(
    launchMascotExpressions.length - 1,
    Math.max(0, Math.floor(random() * launchMascotExpressions.length)),
  );

  return launchMascotExpressions[index] ?? "friendly";
};

export const renderMascotRows = (
  expression: MascotExpression = "friendly",
): ReadonlyArray<ReadonlyArray<MascotSpan>> => {
  const rows = composeRows(expression);
  const height = rows.length;
  const rendered: Array<Array<MascotSpan>> = [];

  for (let row = 0; row < height; row += 2) {
    const spans: Array<MascotSpan> = [];

    for (let column = 0; column < mascotWidth; column++) {
      const top = pixelColor(rows[row]?.[column] ?? ".", column, row, mascotWidth, height);

      const bottom = pixelColor(
        rows[row + 1]?.[column] ?? ".",
        column,
        row + 1,
        mascotWidth,
        height,
      );

      let fg: string | undefined;
      let bg: string | undefined;
      let glyph = " ";

      if (top !== null && bottom !== null) {
        if (sameColor(top, bottom)) {
          fg = rgbHex(top);
          glyph = "█";
        } else {
          fg = rgbHex(top);
          bg = rgbHex(bottom);
          glyph = "▀";
        }
      } else if (top !== null) {
        fg = rgbHex(top);
        glyph = "▀";
      } else if (bottom !== null) {
        fg = rgbHex(bottom);
        glyph = "▄";
      }

      const previous = spans.at(-1);

      if (previous !== undefined && previous.fg === fg && previous.bg === bg) {
        spans[spans.length - 1] = { ...previous, text: previous.text + glyph };
      } else {
        spans.push({ text: glyph, fg, bg });
      }
    }

    rendered.push(spans);
  }

  return rendered;
};
