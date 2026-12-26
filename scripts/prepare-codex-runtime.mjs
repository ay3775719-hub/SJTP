import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexRuntimeResolver } from '../src/main/services/ai/codex/codexRuntimeResolver.ts'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const destination = join(projectRoot, 'vendor', 'codex', 'win32-x64')
const resolver = new CodexRuntimeResolver({ warn: message => console.warn(message) })
const source = await resolver.prepare(destination)
console.log(`Prepared Codex CLI ${source.version} from ${dirname(source.binary)} -> ${destination}`)
