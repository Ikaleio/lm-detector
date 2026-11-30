import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CholeskyDecomposition, Matrix, SingularValueDecomposition } from 'ml-matrix'
import { prepareReferenceRows } from '../shared/builder'
import { PALETTE_COORDINATES, PALETTE_INKS, PALETTE_SIZE, type FingerprintPalette } from '../shared/palette'
import { POSITIONAL_WEIGHTS, positionalFeatures } from '../shared/positional'
import { parseReference } from '../shared/reference'
import { atomicWrite, sha256 } from '../cli/storage'
import { dot, fitTransform, mean, withinClassCovariance } from './math'
import { referencePanel } from './reference'

/**
 * Fits `data/fingerprint_palette.json` once: a shrunk Fisher discriminant over the positional features, whose
 * leading coordinates become inks and tones in `shared/palette.ts`. The file stays frozen afterwards, so new
 * models are projected without moving the colours of earlier ones. Run: bun offline/palette.ts [data-dir] [--refit]
 */
const SHRINKAGE = .3
const SEED = 2026
const CELLS = PALETTE_SIZE ** 2

function fitPalette(referenceText: string): FingerprintPalette {
  const rows = prepareReferenceRows(parseReference(referenceText))
  const ids = [...new Set(rows.map(row => row.source))]
  const labels = rows.map(row => ids.indexOf(row.source))
  const { params, values } = fitTransform(rows.map(row => positionalFeatures(row.numbers)), POSITIONAL_WEIGHTS)
  const { centers, covariance } = withinClassCovariance(values, labels, ids.length, SHRINKAGE, true)
  const dimension = values[0].length
  const center = Array.from({ length: dimension }, (_, i) => mean(centers.map(row => row[i])))

  // With Sw = L Lᵀ, the discriminant directions are L⁻ᵀ u for the leading left singular vectors u of L⁻¹ Cᵀ,
  // where C holds the centred class means; the coordinates then have unit within-model variance per answer.
  const lower = new CholeskyDecomposition(new Matrix(covariance.map(row => Array.from(row)))).lowerTriangularMatrix.to2DArray()
  const whitened = centers.map(row => {
    const solved = new Array<number>(dimension)
    for (let i = 0; i < dimension; i++) {
      let sum = row[i] - center[i]
      for (let j = 0; j < i; j++) sum -= lower[i][j] * solved[j]
      solved[i] = sum / lower[i][i]
    }
    return solved
  })
  const directions = new SingularValueDecomposition(new Matrix(whitened).transpose(), { autoTranspose: true }).leftSingularVectors
  const projection = Array.from({ length: PALETTE_COORDINATES }, (_, k) => {
    const u = directions.getColumn(k), row = new Array<number>(dimension)
    for (let i = dimension - 1; i >= 0; i--) {
      let sum = u[i]
      for (let j = i + 1; j < dimension; j++) sum -= lower[j][i] * row[j]
      row[i] = sum / lower[i][i]
    }
    // Eigenvectors have no sign; make the largest weight positive so a refit gives the same orientation.
    const largest = row.reduce((best, value) => Math.abs(value) > Math.abs(best) ? value : best, 0)
    return row.map(value => Math.sign(largest) * value)
  })

  // Shrink each coordinate toward the centre by its reliability over the fixed three-answer reference groups.
  const index = new Map(rows.map((row, i) => [row.row_id, i]))
  const groups = referencePanel(rows, ids).map(group => {
    const members = group.row_ids.map(id => values[index.get(id)!])
    const centred = center.map((value, i) => mean(members.map(row => row[i])) - value)
    return { label: ids.indexOf(group.model), coordinates: projection.map(row => dot(row, centred)) }
  })
  const variance = (items: number[]) => {
    const centre = mean(items)
    return mean(items.map(value => (value - centre) ** 2))
  }
  const offset: number[] = [], gain: number[] = []
  for (let k = 0; k < PALETTE_COORDINATES; k++) {
    const byModel = ids.map((_, label) => groups.filter(group => group.label === label).map(group => group.coordinates[k]))
    const means = byModel.map(mean), between = variance(means), within = mean(byModel.map(variance))
    offset.push(mean(means))
    gain.push(between / (between + within) / Math.sqrt(between))
  }

  const random = mulberry32(SEED)
  const gumbel = () => -Math.log(-Math.log(random() || Number.MIN_VALUE))
  const inkFields = Array.from({ length: PALETTE_INKS }, () => {
    const smooth = smoothField(random, 1.1)
    return smooth.map(value => 1.3 * value + .35 * gumbel())
  })
  const toneField = smoothField(random, .8)
  const toneBasis: number[][] = []
  for (let j = 0; j < PALETTE_COORDINATES - 3 * PALETTE_INKS; j++) {
    const field = smoothField(random, 1.6)
    for (const previous of toneBasis) {
      const overlap = dot(field, previous) / CELLS
      for (let cell = 0; cell < CELLS; cell++) field[cell] -= overlap * previous[cell]
    }
    toneBasis.push(standardize(field))
  }

  const round = (value: number) => Number(value.toPrecision(7))
  return {
    schema: 'fingerprint-palette-v1', fitted_at: new Date().toISOString(),
    source_reference_sha256: sha256(referenceText), model_ids: ids,
    blocks: params.map((block, j) => ({ mean: block.mean.map(round), scale: block.scale.map(round), weight: POSITIONAL_WEIGHTS[j] })),
    center: center.map(round), projection: projection.map(row => row.map(round)),
    offset: offset.map(round), gain: gain.map(round),
    ink_fields: inkFields.map(field => field.map(round)), tone_field: toneField.map(round), tone_basis: toneBasis.map(field => field.map(round)),
  }
}

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function standardize(field: number[]) {
  const centre = mean(field), spread = Math.sqrt(mean(field.map(value => (value - centre) ** 2)))
  return field.map(value => (value - centre) / spread)
}

/** Gaussian noise blurred with wrap-around edges, then standardised: soft patches without a seam at the border. */
function smoothField(random: () => number, sigma: number) {
  const noise = Array.from({ length: CELLS }, () => Math.sqrt(-2 * Math.log(random() || Number.MIN_VALUE)) * Math.cos(2 * Math.PI * random()))
  const radius = Math.ceil(3 * sigma)
  const kernel = Array.from({ length: 2 * radius + 1 }, (_, i) => Math.exp(-((i - radius) ** 2) / (2 * sigma ** 2)))
  const blur = (field: number[], horizontal: boolean) => field.map((_, cell) => {
    const row = Math.floor(cell / PALETTE_SIZE), column = cell % PALETTE_SIZE
    return kernel.reduce((sum, weight, i) => {
      const shift = (i - radius + PALETTE_SIZE) % PALETTE_SIZE
      return sum + weight * field[horizontal
        ? row * PALETTE_SIZE + (column + shift) % PALETTE_SIZE
        : ((row + shift) % PALETTE_SIZE) * PALETTE_SIZE + column]
    }, 0)
  })
  return standardize(blur(blur(noise, true), false))
}

if (import.meta.main) {
  const dataDir = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'data'
  const path = join(dataDir, 'fingerprint_palette.json')
  if (existsSync(path) && !process.argv.includes('--refit')) {
    throw new Error(`${path} exists. Refitting changes the colours of every model; pass --refit to replace it.`)
  }
  const palette = fitPalette(await readFile(join(dataDir, 'unified_reference.jsonl'), 'utf8'))
  await atomicWrite(path, JSON.stringify(palette) + '\n')
  console.log(`Wrote ${path}: ${palette.model_ids.length} models, ${palette.projection.length} coordinates.`)
}
