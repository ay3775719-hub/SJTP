import { expect, it, vi } from 'vitest'
import { MuseError } from '../../errors'
import type { CodexAppServerManager } from '../ai/codex/CodexAppServerManager'
import { CodexToolBridge } from './CodexToolBridge'
import type { MuseToolRegistry } from './MuseToolRegistry'

const input = { modelId: 'model', workspacePath: 'test' }
function fixture(error: Error) {
  const protocolRequest = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ thread: { id: 'ok' } })
  const manager = { protocolRequest, getRuntimeVersion: () => '0.180.0', setServerRequestHandler: vi.fn(), onProtocolMessage: vi.fn() }
  const registry = { specs: () => [{ name: 'read' }] }
  const bridge = new CodexToolBridge(manager as unknown as CodexAppServerManager, registry as unknown as MuseToolRegistry)
  return { bridge, protocolRequest }
}

it.each([
  Error('temporary network error'), Error('login required'), Error('HTTP 429'), Error('quota_exceeded'),
  Error('timeout while enabling dynamicTools'), Error('connection reset during experimental init'),
  Error('unsupported model'), Error('dynamicTools: unauthorized'), Error('thread/start 超时'),
  new MuseError('CODEX_APP_SERVER_CRASH', 'experimental runtime exited'),
  new MuseError('CODEX_RPC_ERROR', 'unknown field dynamicTools', 429)
])('keeps tools enabled and propagates %s without a retry', async error => {
  const { bridge, protocolRequest } = fixture(error)
  await expect(bridge.startThread(input)).rejects.toBe(error)
  expect(protocolRequest).toHaveBeenCalledTimes(1)
  expect(bridge.capabilities(true)).toMatchObject({ dynamicTools: true, unavailableReason: null })
})

it.each(['unknown field dynamicTools', 'unsupported dynamic_tools', 'experimental API required',
  'unrecognized field', 'parameter not supported', 'unsupported option'])(
  'retries exactly once without tools for a protocol mismatch (%s)', async message => {
    const { bridge, protocolRequest } = fixture(Error(message))
    await expect(bridge.startThread(input)).resolves.toEqual({ threadId: 'ok', toolsEnabled: false })
    expect(protocolRequest).toHaveBeenCalledTimes(2)
    expect(protocolRequest.mock.calls[0]![1]).toHaveProperty('dynamicTools')
    expect(protocolRequest.mock.calls[1]![1]).not.toHaveProperty('dynamicTools')
    expect(bridge.capabilities(true)).toMatchObject({ dynamicTools: false, unavailableReason: expect.stringContaining(message) })
    await expect(bridge.startThread(input)).resolves.toMatchObject({ toolsEnabled: true })
    expect(protocolRequest.mock.calls[2]![1].developerInstructions).toContain('Use only tools')
    expect(bridge.capabilities(true).unavailableReason).toBeNull()
  }
)
