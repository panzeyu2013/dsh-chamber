import { parseGfmWithMath } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/parse.ts'

self.addEventListener('message', ({ data }: MessageEvent<{ id: number; text: string }>) => {
  const { id, text } = data
  try {
    self.postMessage({ id, tree: parseGfmWithMath(text) })
  } catch {
    // This block can display its original text while the worker serves later requests.
    self.postMessage({ id })
  }
})

self.postMessage({ ready: true })
