/**
 * Resolve identity-sensitive peer imports through the installed DSH host during tests.
 *
 * The native integration fixtures create Session instances from the installed host.
 * Redirecting the project import to that same module matches deployed peer resolution
 * and keeps Session private fields and appendPluginRecord in one class identity.
 */
import { realpathSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { installedHostAnchor } from './native-anchor.ts'

const anchor = installedHostAnchor()
const require = createRequire(anchor)
const mapped = new Map<string, string>(
  ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-data'].map(
    specifier => [specifier, pathToFileURL(realpathSync(require.resolve(specifier))).href],
  ),
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = mapped.get(specifier)
    if (target !== undefined) {
      return { url: target, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
