import { positionalFeatures } from './positional'

/**
 * Frozen colour mapping, stored in `data/fingerprint_palette.json` and fitted once by `offline/palette.ts`.
 * Refitting changes the colours of every model, so enrolment and retraining leave it alone.
 */
export interface FingerprintPalette {
  schema: 'fingerprint-palette-v1'
  fitted_at: string
  source_reference_sha256: string
  model_ids: string[]
  /** Normalisation of the four positional feature blocks, as in the ranker's positional head. */
  blocks: { mean: number[]; scale: number[]; weight: number }[]
  center: number[]
  /** One row per coordinate; coordinate k is (projection[k] · (x - center) - offset[k]) * gain[k]. */
  projection: number[][]
  offset: number[]
  gain: number[]
  /** Fixed per-cell fields shared by every fingerprint: one per ink, the base tone and one per tone coordinate. */
  ink_fields: number[][]
  tone_field: number[]
  tone_basis: number[][]
}

/** Cells per side of the square palette. */
export const PALETTE_SIZE = 12
/** Coordinates 3k, 3k+1 and 3k+2 describe ink k; the rest move the light and dark cells. */
export const PALETTE_INKS = 6
export const PALETTE_COORDINATES = 3 * PALETTE_INKS + 6
const CELLS = PALETTE_SIZE ** 2
const DEEP_CELLS = 23
const LIGHT_CELLS = 21

const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0)

/** Each block is centred, scaled, set to unit length and weighted, as `fitTransform` does during fitting. */
export function paletteFeatures(numbers: number[], blocks: FingerprintPalette['blocks']): number[] {
  return positionalFeatures(numbers).flatMap((block, j) => {
    const { mean, scale, weight } = blocks[j]
    const scaled = block.map((value, i) => (value - mean[i]) / scale[i])
    const length = Math.max(Math.sqrt(dot(scaled, scaled)), 1e-12)
    return scaled.map(value => value / length * Math.sqrt(weight))
  })
}

/** Coordinates of a group of answers; the features are averaged first, so one group gives one palette. */
export function paletteCoordinates(answers: number[][], palette: FingerprintPalette): number[] {
  const rows = answers.map(numbers => paletteFeatures(numbers, palette.blocks))
  const centred = palette.center.map((value, i) => rows.reduce((sum, row) => sum + row[i], 0) / rows.length - value)
  return palette.projection.map((row, k) => (dot(row, centred) - palette.offset[k]) * palette.gain[k])
}

function oklchToLinearRgb(l: number, c: number, h: number): number[] {
  const a = c * Math.cos(h * Math.PI / 180), b = c * Math.sin(h * Math.PI / 180)
  const long = (l + .3963377774 * a + .2158037573 * b) ** 3
  const medium = (l - .1055613458 * a - .0638541728 * b) ** 3
  const short = (l - .0894841775 * a - 1.2914855480 * b) ** 3
  return [
    4.0767416621 * long - 3.3077115913 * medium + .2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - .3413193965 * short,
    -.0041960863 * long - .7034186147 * medium + 1.7076147010 * short,
  ]
}

const inGamut = (rgb: number[]) => rgb.every(value => value >= -1e-4 && value <= 1 + 1e-4)

/** sRGB hex for an OKLCH colour; chroma is lowered until the colour fits, so lightness and hue stay put. */
function hex(l: number, c: number, h: number): string {
  if (!inGamut(oklchToLinearRgb(l, c, h))) {
    let low = 0, high = c
    for (let step = 0; step < 16; step++) {
      const middle = (low + high) / 2
      if (inGamut(oklchToLinearRgb(l, middle, h))) low = middle
      else high = middle
    }
    c = low
  }
  return '#' + oklchToLinearRgb(l, c, h).map(value => {
    const linear = Math.min(1, Math.max(0, value))
    const encoded = linear <= .0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - .055
    return Math.round(encoded * 255).toString(16).padStart(2, '0')
  }).join('')
}

const wrap = (h: number) => (h % 360 + 360) % 360
/** Moves hue `h` toward `target` by at most `amount` degrees. */
function towards(h: number, target: number, amount: number) {
  const difference = wrap(target - h + 180) - 180
  return h + Math.sign(difference) * Math.min(Math.abs(difference), amount)
}
/** 1 at orange-yellow, falling to 0 for blues and purples. */
const warmth = (h: number) => Math.exp(-(((wrap(h - 75 + 180) - 180) / 50) ** 2))

/** The angle of a coordinate pair as a hue. Hues 100–140 (olive and khaki) are skipped so that no ink looks muddy. */
function inkHue(x: number, y: number) {
  const t = wrap(Math.atan2(y, x) * 180 / Math.PI) / 360 * 320
  return t < 100 ? t : t + 40
}

/** Shadows of warm inks turn toward red and the others toward blue, never toward brown; lights turn toward yellow. */
function tone(h: number, c: number, level: number) {
  if (level === 0) return hex(.40, Math.min(c, .13), h > 15 && h < 100 ? wrap(h - 35) : towards(h, 265, 15))
  if (level === 1) return hex(.68 + .1 * warmth(h), c, h)
  return hex(.89, c * .45, towards(h, 90, 10))
}

/**
 * Hex colours of the palette, row by row. Inks claim cells through fixed fields, so fingerprints with the
 * same inks in similar amounts look alike; tone coordinates move the dark and light cells.
 */
export function paletteCells(coordinates: number[], palette: FingerprintPalette): string[] {
  const inks = Array.from({ length: PALETTE_INKS }, (_, k) => {
    const [x, y, w] = coordinates.slice(3 * k, 3 * k + 3)
    return {
      hue: inkHue(x, y), chroma: .05 + .17 * Math.tanh(Math.hypot(x, y)),
      // Earlier coordinates separate models better, so their inks cover a little more.
      weight: 1.4 * (.9 * Math.tanh(w / 1.2) + .6 - 1.2 * k / (PALETTE_INKS - 1)),
    }
  })
  const pattern = Array.from({ length: CELLS }, (_, cell) =>
    palette.tone_basis.reduce((sum, field, j) => sum + coordinates[3 * PALETTE_INKS + j] * field[cell], 0))
  const spread = Math.max(Math.sqrt(pattern.reduce((sum, value) => sum + value * value, 0) / CELLS), 1e-9)
  const levels = new Array<number>(CELLS)
  Array.from({ length: CELLS }, (_, cell) => cell)
    .sort((a, b) => (.6 * pattern[a] / spread + .8 * palette.tone_field[a]) - (.6 * pattern[b] / spread + .8 * palette.tone_field[b]))
    .forEach((cell, rank) => { levels[cell] = rank < DEEP_CELLS ? 0 : rank < CELLS - LIGHT_CELLS ? 1 : 2 })
  return levels.map((level, cell) => {
    let best = 0
    for (let k = 1; k < PALETTE_INKS; k++) {
      if (inks[k].weight + palette.ink_fields[k][cell] > inks[best].weight + palette.ink_fields[best][cell]) best = k
    }
    return tone(inks[best].hue, inks[best].chroma, level)
  })
}
