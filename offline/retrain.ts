import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { prepareReferenceRows } from '../shared/builder'
import { parseReference } from '../shared/reference'
import { encodeDetector } from '../shared/detector-codec'
import type { SharedDetector } from '../shared/shared-detector'
import type { Bank } from '../shared/types'
import { atomicWrite, missing, sha256 } from '../cli/storage'
import { calibrate } from './calibrate'
import { fileHash, serialize } from './export'
import { referencePanel } from './reference'
import { fitRanker, prepareTrainingRows } from './train'

async function optionalHash(path: string) {
  return fileHash(path).catch(error => { if (missing(error)) return null; throw error })
}

export async function retrain(dataDir: string, progress: (message: string) => void = () => {}) {
  progress('VALIDATE reference data and bank')
  const referencePath = join(dataDir, 'unified_reference.jsonl'), bankPath = join(dataDir, 'unified_bank.json')
  const referenceBytes = await readFile(referencePath), bankBytes = await readFile(bankPath)
  const referenceSha = sha256(referenceBytes), bankSha = sha256(bankBytes)
  const bank: Bank = JSON.parse(bankBytes.toString())
  if (bank.schema !== 'robust-number-fingerprint-bank' || bank.reference_sha256 !== referenceSha) {
    throw new Error('Reference data and bank differ; rebuild the bank first.')
  }
  const ids = bank.models.map(model => model.id)
  if (ids.length < 2 || new Set(ids).size !== ids.length) throw new Error('Ranking needs at least two distinct models.')
  const rows = prepareReferenceRows(parseReference(referenceBytes.toString()))
  if (new Set(rows.map(row => row.source)).size !== ids.length || rows.some(row => !ids.includes(row.source))
    || bank.models.some(model => rows.filter(row => row.source === model.id).length !== model.response_count)
    || bank.robust.training_rows !== rows.length || JSON.stringify(bank.robust.model_order) !== JSON.stringify(ids)) {
    throw new Error('Reference rows and bank statistics differ; rebuild the bank first.')
  }
  const panel = referencePanel(rows, ids), training = prepareTrainingRows(rows)
  const detectorPath = join(dataDir, 'shared_detector.bin'), previousSha = await optionalHash(detectorPath)
  // Names this run inside the detector; nothing is written until calibration passes.
  const run = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`
  progress(`TRAIN ${run}`)
  const ranker = fitRanker(training, ids)
  const artifact: SharedDetector & { bank_robust_sha256: string; probability_status: string } = {
    schema: 'shared-detector-v2', source_run: run, base_sha256: sha256(serialize(ranker)),
    source_reference_sha256: referenceSha, bank_built_at: bank.built_at,
    bank_robust_sha256: sha256(serialize(bank.robust)), model_ids: ids,
    response_counts: bank.models.map(model => model.response_count), ranker,
    calibration: null, calibration_sha256: null, probability_status: 'unavailable',
  }
  progress('CALIBRATE 78 held-out ranker fits')
  const calibration = calibrate(run, training, panel, artifact, progress)
  if (!calibration.passed) throw new Error('Nested calibration rejected the detector; the METRICS line above has the gate values.')

  progress('EXPORT detector after calibration passed')
  artifact.calibration = calibration.head
  artifact.calibration_sha256 = sha256(serialize(calibration.head))
  artifact.probability_status = 'reference_calibrated'
  const payload = encodeDetector(artifact)
  if (await fileHash(referencePath) !== referenceSha || await fileHash(bankPath) !== bankSha
    || await optionalHash(detectorPath) !== previousSha) {
    throw new Error('Reference inputs or the installed detector changed during fitting.')
  }
  await atomicWrite(detectorPath, payload)
  return { path: detectorPath, bytes: payload.length, sha256: sha256(payload), models: ids.length }
}
