import { redactPrivateMetadata } from '@fingerpoint/shared/privacy'
import { isLocalApiUrl } from '@fingerpoint/shared/api-url'
import { coded, endpoint, testApi as testApiShared, type CompletionTransport } from '@fingerpoint/shared/detection'
import { assertTokenizerBank, type TokenizerBank } from '@fingerpoint/shared/tokenizer-bank'
import { probeTokenizer as probeTokenizerShared, tokenizerReport, type TokenizerRun } from '@fingerpoint/shared/tokenizer-probe'
import { generateChallenges } from '@fingerpoint/shared/challenge-browser.js'
import { parseNumbers, requestedNumbers } from '@fingerpoint/shared/fingerprint-core.js'
import { analyzeSharedOutputs } from '@fingerpoint/shared/shared-detector'
import { paletteCells, paletteCoordinates, type FingerprintPalette } from '@fingerpoint/shared/palette'
import type { Analysis, ApiConfig, Bank, Challenge, CollectionProgress, Output } from '@fingerpoint/shared/types'
import { parseReference, referenceSamples } from '@fingerpoint/shared/reference'
import type { ReferenceBatch, ReferenceSample } from '@fingerpoint/shared/reference'
import type { PromptRenderer } from '@fingerpoint/shared/completion-request'
import type { WebApiConfig } from './config'
import { directHeaders, directInit } from './route'
import { readStaticData } from './static-data'
import { loadDetector } from './detector'
export { generateChallenges, parseNumbers }

export interface ReferenceEntry { batch: ReferenceBatch; sample: ReferenceSample }
let current:Bank|undefined, referenceCache:ReferenceBatch[]|undefined
let loading:Promise<Bank>|undefined
function worker<T>(data:unknown,onProgress?:(text:string)=>void,fallback?:()=>T):Promise<T>{
  return new Promise((resolve,reject)=>{
    let w:Worker|undefined,finished=false
    const stop=()=>{finished=true;w?.terminate()}
    const unavailable=()=>{
      if(finished)return
      stop()
      if(fallback){try{resolve(fallback())}catch(error){reject(error)}}
      else reject(new Error('检测计算无法启动，请刷新页面后重试。'))
    }
    try{
      w=new Worker(new URL('./fingerprint.worker.ts',import.meta.url),{type:'module'})
      w.onmessage=({data})=>{
        if(finished)return
        if(data.progress){onProgress?.(data.progress);return}
        stop()
        if(data.error)reject(new Error(data.error));else resolve(data.result)
      }
      w.onerror=unavailable
      w.onmessageerror=unavailable
      w.postMessage(data)
    }catch{unavailable()}
  })
}
export async function loadBank():Promise<Bank>{
  if(current)return current
  if(loading)return loading
  loading=readStaticData('unified_bank.json').then(data=>JSON.parse(data) as Bank).then((bank:Bank)=>{current=bank;return bank}).catch(error=>{loading=undefined;throw error})
  return loading
}
export async function loadReferences():Promise<ReferenceBatch[]>{await loadBank();if(!referenceCache)referenceCache=parseReference(await readStaticData('unified_reference.jsonl'));return referenceCache}
export async function loadSamples(model:string):Promise<ReferenceEntry[]>{return [...referenceSamples((await loadReferences()).filter(batch=>batch.model.id===model))]}
let paletteLoading:Promise<FingerprintPalette>|undefined
/** The frozen palette mapping; small enough to fetch when a result needs it. */
export function loadPalette():Promise<FingerprintPalette>{
  return paletteLoading ??= readStaticData('fingerprint_palette.json').then(text=>JSON.parse(text) as FingerprintPalette)
    .catch(error=>{paletteLoading=undefined;throw error})
}
/** Palette of the answers the analysis accepted, mapped like the library palettes; null when none was accepted. */
export async function answerPalette(outputs:Output[],analysis:Analysis):Promise<string[]|null>{
  const answers=outputs.filter((_,i)=>analysis.diagnostics[i]?.accepted).map(output=>requestedNumbers(parseNumbers(output.text),output.expected_count))
  if(!answers.length)return null
  const palette=await loadPalette()
  return paletteCells(paletteCoordinates(answers,palette),palette)
}
export async function analyze(outputs:Output[],bank:Bank):Promise<Analysis>{
  const detector=await loadDetector()
  const options={allowPartial:true}
  return worker({action:'analyze',outputs,bank,detector,options},undefined,()=>analyzeSharedOutputs(outputs,bank,detector,options))
}
function sanitize(value:unknown):unknown {
  if(typeof value==='string')return redactPrivateMetadata(value.replace(/\bsk-[\w-]+/g,'[REDACTED]'))
  if(Array.isArray(value))return value.map(sanitize)
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>!['api_key','apiKey','authorization','access_token','refresh_token'].includes(k)).map(([k,v])=>[k,sanitize(v)]))
  return value
}
function download(name:string,content:string,type='application/json'){
  const object=URL.createObjectURL(new Blob([content],{type})),a=document.createElement('a');a.href=object;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(object),1000)
}
export async function exportReferences(){download('unified_reference.jsonl',(await loadReferences()).map(batch=>JSON.stringify(sanitize(batch))).join('\n')+'\n','application/x-ndjson')}
export function exportBank(bank:Bank){download('unified_bank.json',JSON.stringify(sanitize(bank),null,2)+'\n')}
/** The tokenizer probe shown beside the result; it travels as reference information and never changes the candidates. */
export interface ResultTokenizer { run:TokenizerRun; bank:TokenizerBank; startedAt:number; model:string }
export function exportAnalysis(result:Analysis,probe?:ResultTokenizer){
  const candidates=result.results.map(r=>({model:r.model,name:r.display_name,confidence:r.probability}))
  // Counts, probe ids, response model names and the claimed model leave with the result; the address and key stay behind.
  const tokenizer=probe?tokenizerReport(probe.run,probe.bank,{createdAt:probe.startedAt,model:probe.model}):undefined
  download('fingerprint-result.json',JSON.stringify(sanitize({candidates,tokenizer}),null,2)+'\n')
}
/** Chat Completions and Responses omit their optional output limits on both routes. */
function browserBody(config:ApiConfig,body:Record<string,unknown>){
  const requestBody={...body}
  if(config.format==='responses')delete requestBody.max_output_tokens
  else if(config.format==='openai')delete requestBody.max_tokens
  return requestBody
}
/** Sends the request to the site proxy or a self-deployed Worker, which both run `worker/main.js`. */
const proxyTransport = (proxy:string):CompletionTransport => (url,config,body,signal) => {
  const stream=config.format==='gemini'?config.stream??true:Boolean(body.stream)
  const headers={'Content-Type':'application/json',Authorization:`Bearer ${config.apiKey}`,Accept:stream?'text/event-stream':'application/json'}
  return fetch(proxy,{method:'POST',headers,body:JSON.stringify({url,format:config.format,body:browserBody(config,body)}),signal,redirect:'error',credentials:'omit',cache:'no-store'})
}
/**
 * Calls the endpoint from the browser. A network-level failure here may be a wrong address or network, or an API that
 * does not allow browser CORS; the browser cannot tell them apart, so it gets its own code.
 */
const directTransport:CompletionTransport = (url,config,body,signal) =>
  fetch(url,{...directInit,method:'POST',headers:directHeaders(config,config.apiKey,config.format==='gemini'?config.stream??true:Boolean(body.stream)),body:JSON.stringify(browserBody(config,body)),signal})
    .catch(error => {
      if (!(error instanceof TypeError)) throw error
      const code = isLocalApiUrl(new URL(url)) ? 'local_direct_network' : 'direct_network'
      throw coded('The browser could not call the API directly.', code)
    })
/** A proxied route names its relay, so a later settings change cannot redirect a running job. */
export type Route = {kind:'direct'}|{kind:'proxy';endpoint:string}
export const transportFor = (route:Route):CompletionTransport => route.kind==='direct'?directTransport:proxyTransport(route.endpoint)
let promptRendering:Promise<PromptRenderer>|undefined
/** Image mode downloads its font and drawing code when it draws its first prompt. */
const renderPrompt:PromptRenderer = async prompt => {
  promptRendering ??= import('@fingerpoint/shared/prompt-image').then(async ({PROMPT_FONT_URL,promptRenderer})=>{
    const response=await fetch(PROMPT_FONT_URL)
    if(!response.ok)throw new Error('图片模式的字体加载失败，请刷新页面后重试。')
    return promptRenderer(await response.arrayBuffer())
  }).catch(error=>{promptRendering=undefined;throw error})
  return (await promptRendering)(prompt)
}
export const testApi = (config:WebApiConfig,challenges:Challenge[],onProgress:(p:CollectionProgress)=>void,route:Route,signal?:AbortSignal) =>
  testApiShared(config,challenges,onProgress,signal,transportFor(route),config.image?renderPrompt:undefined)

let tokenizerBankLoading:Promise<TokenizerBank>|undefined
export function loadTokenizerBank():Promise<TokenizerBank>{
  return tokenizerBankLoading ??= readStaticData('tokenizer_bank.json').then(text=>{
    const bank=JSON.parse(text) as unknown
    assertTokenizerBank(bank)
    return bank
  }).catch(error=>{tokenizerBankLoading=undefined;throw error})
}
/** Four probes in flight when parallel requests are on, otherwise one at a time for the fewest requests. */
export const probeTokenizer = (config:ApiConfig,bank:TokenizerBank,route:Route,signal:AbortSignal,onUpdate:(run:TokenizerRun)=>void) =>
  probeTokenizerShared(config,bank,{url:endpoint(config),transport:transportFor(route),concurrency:config.parallel?4:1,signal,onUpdate})
