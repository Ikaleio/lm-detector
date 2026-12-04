import { analyzeSharedOutputs } from '@lmfpd/shared/shared-detector'
self.onmessage = ({data}) => {
  try {
    const result = analyzeSharedOutputs(data.outputs,data.bank,data.detector,data.options)
    self.postMessage({result})
  } catch(error) {self.postMessage({error:error instanceof Error ? error.message:'计算失败'})}
}
