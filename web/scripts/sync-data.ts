import { mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { constants, zstdCompressSync } from 'node:zlib'
import { decodeDetector } from '@fingerpoint/shared/detector-codec'
import { parseNumbers, requestedNumbers } from '@fingerpoint/shared/fingerprint-core.js'
import { paletteCells, paletteCoordinates, type FingerprintPalette } from '@fingerpoint/shared/palette'
import { redactPrivateMetadata } from '@fingerpoint/shared/privacy'
import { parseReference, referenceSamples } from '@fingerpoint/shared/reference'
import { nearestModels, supportsSharedDetector } from '@fingerpoint/shared/shared-detector'
import { assertTokenizerBank } from '@fingerpoint/shared/tokenizer-bank'
import type { BankModel } from '@fingerpoint/shared/types'

try {
  await stat('data/.pending-enrollment')
  throw new Error('入库事务尚未完成，请重跑 enroll 恢复后再构建。')
} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
const referenceBytes = await readFile('data/unified_reference.jsonl', 'utf8')
const bank = JSON.parse(await readFile('data/unified_bank.json', 'utf8'))
if (bank.reference_sha256 !== createHash('sha256').update(referenceBytes).digest('hex')) {
  throw new Error('参考数据与派生库不匹配，不能发布。请先完成入库或重建。')
}
const batches = parseReference(referenceBytes)
const sampleCounts = new Map<string, number>()
/** Answers with at least the 80 valid numbers that training requires; each model's palette averages them. */
const answers = new Map<string, number[][]>()
/**
 * A model joins the library with its first reference batch and was last updated with its latest one;
 * imported batches have no `created_at`, so their answers' timestamps stand in.
 */
const addedAt = new Map<string, number>()
const updatedAt = new Map<string, number>()
for (const { batch, sample } of referenceSamples(batches)) {
  sampleCounts.set(batch.model.id, (sampleCounts.get(batch.model.id) ?? 0) + 1)
  const numbers = requestedNumbers(parseNumbers(sample.text), sample.expected_count)
  if (numbers.length >= 80) answers.set(batch.model.id, [...answers.get(batch.model.id) ?? [], numbers])
  const time = Date.parse(batch.created_at ?? sample.started_at ?? sample.finished_at ?? '')
  if (time < (addedAt.get(batch.model.id) ?? Infinity)) addedAt.set(batch.model.id, time)
  if (time > (updatedAt.get(batch.model.id) ?? -Infinity)) updatedAt.set(batch.model.id, time)
}
if (sampleCounts.size !== bank.models.length || bank.models.some((model: { id: string; response_count: number }) => sampleCounts.get(model.id) !== model.response_count)) {
  throw new Error('参考样本数与派生库不匹配，不能发布。')
}
const references = batches.map(batch => JSON.stringify(redactPrivateMetadata(batch))).join('\n') + '\n'
const detectorBytes = await readFile('data/shared_detector.bin')
const detector = decodeDetector(detectorBytes)
const tokenizerBankText = await readFile('data/tokenizer_bank.json', 'utf8')
assertTokenizerBank(JSON.parse(tokenizerBankText))
const paletteText = await readFile('data/fingerprint_palette.json', 'utf8')
const palette: FingerprintPalette = JSON.parse(paletteText)
if (palette.schema !== 'fingerprint-palette-v1') throw new Error('指纹色图参数格式不正确。')
const publicBank = redactPrivateMetadata(bank)
publicBank.reference_sha256 = createHash('sha256').update(references).digest('hex')
if (!supportsSharedDetector(bank, detector)) throw new Error('派生库与检测器不匹配，不能发布。请先运行 fpd retrain。')
nearestModels(detector).forEach((neighbors, i) => { publicBank.models[i].nearest_models = neighbors })
for (const model of publicBank.models as BankModel[]) {
  const added = addedAt.get(model.id), updated = updatedAt.get(model.id)
  if (added !== undefined) model.added_at = new Date(added).toISOString()
  if (updated !== undefined) model.updated_at = new Date(updated).toISOString()
  // The projection is frozen, so a model's palette changes only when its own reference answers change.
  model.palette = paletteCells(paletteCoordinates(answers.get(model.id)!, palette), palette)
}
const chunkSize = 4 * 1024 * 1024
/** `bytes` is the compressed size, which the browser uses to report download progress. */
const manifest: Record<string, { parts: string[]; bytes: number }> = {}
/** SHA-256 of the uncompressed content, which SDKs check after decompression. */
const sha256: Record<string, string> = {}
async function publish(name: string, content: string | Uint8Array) {
  sha256[name] = createHash('sha256').update(content).digest('hex')
  const compressed = zstdCompressSync(content, { params: { [constants.ZSTD_c_compressionLevel]: 19 } })
  const digest = createHash('sha256').update(compressed).digest('hex').slice(0, 16)
  const parts: string[] = []
  for (let offset = 0; offset < compressed.length; offset += chunkSize) {
    const part = `${name}.${digest}.${parts.length}.zst`
    await writeFile(`web/public/data/chunks/${part}`, compressed.subarray(offset, offset + chunkSize))
    parts.push(part)
  }
  manifest[name] = { parts, bytes: compressed.length }
}
await rm('web/public/data', { recursive: true, force: true })
await mkdir('web/public/data', { recursive: true })
await mkdir('web/public/data/chunks')
await publish('unified_reference.jsonl', references)
await publish('unified_bank.json', JSON.stringify(publicBank))
await publish('shared_detector.bin', detectorBytes)
await publish('tokenizer_bank.json', tokenizerBankText)
await publish('fingerprint_palette.json', paletteText)
await writeFile('web/public/data/manifest.json', JSON.stringify(manifest))
// The SDKs download only the detector. Scoring also needs the model names and counts, which are small enough to inline.
const models = publicBank.models.map(({ id, display_name, family, family_name, response_count }: BankModel) =>
  ({ id, display_name, family, family_name, response_count }))
await writeFile('web/public/data/bundle.json', JSON.stringify({
  schema: 'lmfpd-data-v1', detector_schema: detector.schema, built_at: bank.built_at, models,
  files: { 'shared_detector.bin': { ...manifest['shared_detector.bin'], sha256: sha256['shared_detector.bin'] } },
}))
await mkdir('web/.generated', { recursive: true })
await writeFile('web/.generated/unified_bank.json', JSON.stringify(publicBank, null, 2) + '\n')
console.log(`Synced ${batches.length} reference batches, ${[...sampleCounts.values()].reduce((sum, count) => sum + count, 0)} samples and their derived bank.`)
