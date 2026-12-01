import { describe, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { generateUnifiedPatch } from '@earendil-works/pi-coding-agent'
import { rememberContract, forgetContract } from '../src/cli/delta-cli.ts'
import type { Host } from '../src/core/host.ts'
import { fileStore } from '../src/core/store.ts'
import {
  CURRENT_THREAD_ENV,
  key,
  load,
  save,
  stateFor,
  STRICT_EXTERNAL_HASH_ENV,
  syncSessionEnv,
  withdrawSessionEnv,
} from '../src/core/session-state.ts'
import {
  extractJeitoEditPaths,
  messageUpdates,
  OMITTED_TOOLS,
  recordedMessage,
  toolInfo,
} from '../src/recording/content.ts'
import { recordCommitted, recordFromNow, stageOutboxRecord } from '../src/recording/delivery.ts'
import { capturesEdits, startCapture } from '../src/recording/edit-capture.ts'
import { isSecretFilename, redactText, redactUpdate, stripAcpTags } from '../src/recording/redact.ts'
import { cleanTitle } from '../src/recording/title.ts'
import { useDataDirectory } from '../src/setup/activation.ts'
import { trackedIgnoredSecrets } from '../src/sharing/share.ts'
import {
  childLink,
  exportParent,
  HERDR_SUBAGENT_ID_ENV,
  HERDR_SUBAGENT_NAME_ENV,
  PARENT_ENV,
  readActiveParentBridge,
  withdrawParent,
} from '../src/subagents/subagents.ts'
import { startDelta } from './kit/index.ts'

const message = (value: Record<string, unknown>) => value as unknown as AgentMessage
describe('jeito edit & codemode content translation', () => {
  test('extracts single and multi-file [path#HASH] headers cleanly', () => {
    expect(extractJeitoEditPaths({ input: '[src/a.ts#A1B2C3D4]\nREPLACE 1..2:\n+ok' })).toEqual(['src/a.ts'])
    expect(
      extractJeitoEditPaths({
        input:
          '[src/a.ts#A1B2C3D4]\nREPLACE 1:\n+a\n\n[src/b.ts#DEADBEEF]\nDELETE 3\n[src/a.ts#A1B2C3D4]\nINSERT AFTER 2:\n+c',
      }),
    ).toEqual(['src/a.ts', 'src/b.ts'])
    expect(extractJeitoEditPaths({ path: 'src/stock.ts' })).toEqual([])
  })

  test('renders clean titles for jeito edit, commitShadow, codemode, refs, docs_search, and diff', () => {
    expect(toolInfo('edit', { input: '[src/a.ts#A1B2C3D4]\nREPLACE 1:\n+x' }, '/repo', '/repo')).toEqual({
      title: 'Edit src/a.ts',
      kind: 'edit',
    })
    expect(
      toolInfo(
        'edit',
        { input: '[src/a.ts#A1B2C3D4]\nREPLACE 1:\n+x\n[src/b.ts#B1B2C3D4]\nDELETE 2' },
        '/repo',
        '/repo',
      ),
    ).toEqual({
      title: 'Edit src/a.ts (+1 more)',
      kind: 'edit',
    })
    expect(toolInfo('edit', { commitShadow: 'shd_abc123' }, '/repo', '/repo')).toEqual({
      title: 'Edit commit shd_abc123',
      kind: 'edit',
    })
    expect(toolInfo('codemode', { code: 'return 1' }, '/repo', '/repo')).toEqual({
      title: 'Codemode',
      kind: 'execute',
    })
    expect(toolInfo('codemode', { interpreter: 'node', code: 'return 1' }, '/repo', '/repo')).toEqual({
      title: 'Codemode (node)',
      kind: 'execute',
    })
    expect(toolInfo('refs', { target: 'src/a.ts:fn' }, '/repo', '/repo')).toEqual({
      title: 'Refs src/a.ts:fn',
      kind: 'search',
    })
    expect(toolInfo('docs_search', { query: 'contract' }, '/repo', '/repo')).toEqual({
      title: 'Docs "contract"',
      kind: 'search',
    })
    expect(toolInfo('diff', { view: 'seams' }, '/repo', '/repo')).toEqual({
      title: 'Diff seams',
      kind: 'read',
    })
  })

  test('emits ACP git_patch diffs for jeito [path#HASH] multi-file edits from details.files and snapshots', () => {
    const input = { input: '[src/a.ts#A1B2C3D4]\nREPLACE 1:\n+const x = 2\n' }
    const result = recordedMessage(
      message({
        role: 'toolResult',
        toolCallId: 'call-jeito-1',
        toolName: 'edit',
        content: [{ type: 'text', text: '[src/a.ts#99999999]' }],
        details: {
          schemaVersion: 1,
          files: [{ path: 'src/a.ts', operation: 'edit', status: 'landed', effect: 'landed' }],
        },
        isError: false,
      }),
    )!
    const updates = messageUpdates(result, 'm-jeito', {
      root: '/repo',
      cwd: '/repo',
      inputs: new Map([['call-jeito-1', input]]),
      priorMultiFiles: new Map([
        ['call-jeito-1', new Map([['/repo/src/a.ts', { existed: true, text: 'const x = 1\n' }]])],
      ]),
      afterFiles: new Map([['call-jeito-1', new Map([['/repo/src/a.ts', 'const x = 2\n']])]]),
      patch: (p, before, after) => generateUnifiedPatch(p, before, after),
    })
    expect(updates).toHaveLength(1)
    const diffItem = (updates[0]!.content as Record<string, unknown>[]).find((item) => item.type === 'diff') as {
      type: string
      changes: { operation: string; path: string }[]
      patch?: { format: string; text: string }
    }
    expect(diffItem).toBeDefined()
    expect(diffItem.changes).toEqual([{ operation: 'modify', path: '/repo/src/a.ts' }])
    expect(diffItem.patch?.format).toBe('git_patch')
    expect(diffItem.patch?.text).toContain('--- a/src/a.ts')
    expect(diffItem.patch?.text).toContain('+++ b/src/a.ts')
    expect(diffItem.patch?.text).toContain('-const x = 1')
    expect(diffItem.patch?.text).toContain('+const x = 2')
  })
})

describe('delta 0.29.1 thread capture attribution', () => {
  test('captures bash, edit, write, and codemode calls only on contract >= 11', async () => {
    for (const tool of ['bash', 'edit', 'write', 'codemode', 'Bash', 'Edit']) expect(capturesEdits(tool)).toBe(true)
    for (const tool of ['read', 'grep', 'find', 'ls', 'refs']) expect(capturesEdits(tool)).toBe(false)

    const ran: string[][] = []
    let now = 1_700_000_000_000
    const host = fakeHost({
      dataDir: '/tmp/unused',
      cwd: '/repo',
      now: () => now,
      run: async (argv) => {
        ran.push(argv)
        if (argv[0] === 'sh')
          return {
            stdout: 'installed /Applications/Delta.app/Contents/MacOS/delta\n',
            stderr: '',
            exitCode: 0,
            isStdoutTruncated: false,
            isStderrTruncated: false,
          }
        return {
          stdout: '{"operation":"capture","status":"ok"}\n',
          stderr: '',
          exitCode: 0,
          isStdoutTruncated: false,
          isStderrTruncated: false,
        }
      },
    })

    rememberContract('sess-old', 8)
    expect(
      startCapture(host, 'sess-old', { reference: 'thread-1', externalId: 'sess-old', toolUseId: 'c1' }),
    ).toBeUndefined()
    forgetContract('sess-old')

    rememberContract('sess-new', 11)
    const cap = startCapture(host, 'sess-new', { reference: 'thread-1', externalId: 'sess-new', toolUseId: 'call-9' })
    expect(cap).toBeDefined()
    now += 250
    cap!.stop()
    cap!.stop() // idempotent
    await new Promise((r) => setTimeout(r, 20))
    forgetContract('sess-new')

    const captureCalls = ran.filter((argv) => argv.includes('capture'))
    expect(captureCalls).toHaveLength(2)
    expect(captureCalls[0]).toEqual([
      '/Applications/Delta.app/Contents/MacOS/delta',
      '--json',
      'thread',
      'capture',
      'start',
      'thread-1',
      '--source',
      'pi',
      '--external-id',
      'sess-new',
      '--tool-call-id',
      'call-9',
      '--started-at',
      '1700000000000',
    ])
    expect(captureCalls[1]).toEqual([
      '/Applications/Delta.app/Contents/MacOS/delta',
      '--json',
      'thread',
      'capture',
      'stop',
      'thread-1',
      '--source',
      'pi',
      '--external-id',
      'sess-new',
      '--tool-call-id',
      'call-9',
      '--ended-at',
      '1700000000250',
    ])
  })
})

describe('Herdr active-parent bridge', () => {
  test('bridges live parent across Herdr panes in same repo and git worktrees, ignores unrelated terminals, and cleans up', async () => {
    const base = mkdtempSync(join(tmpdir(), 'jeito-delta-herdr-'))
    try {
      const dataDir = join(base, 'delta')
      const repo = join(base, 'repo')
      const worktree = join(base, 'wt-worker')
      mkdirSync(repo, { recursive: true })
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
      git('init', '-q')
      git('config', 'user.email', 'test@example.com')
      git('config', 'user.name', 'Test')
      writeFileSync(join(repo, 'a.txt'), 'hello\n')
      git('add', '.')
      git('commit', '-qm', 'init')
      git('worktree', 'add', '-q', '-b', 'feat', worktree)

      const parentHost = fakeHost({ dataDir, cwd: repo })
      rememberContract('parent-sess', 11)
      await save(parentHost, { session: 'parent-sess', thread: 'thr_parent', snapshot: true, next: 1, pending: [] })
      exportParent(parentHost, { session: 'parent-sess', thread: 'thr_parent', snapshot: true, next: 1, pending: [] })

      // 1. Sibling non-Herdr terminal (no DELTA_PI_PARENT, no PI_SUBAGENT_ID) must NOT hijack parent
      const siblingHost = fakeHost({ dataDir, cwd: repo })
      expect(await childLink(siblingHost, 'sibling-sess')).toBeUndefined()

      // 2. Herdr subagent in same cwd (DELTA_PI_PARENT dropped by herdr daemon, PI_SUBAGENT_ID set) discovers parent!
      const herdrSameCwd = fakeHost({
        dataDir,
        cwd: repo,
        env: { [HERDR_SUBAGENT_ID_ENV]: 'sub-1', [HERDR_SUBAGENT_NAME_ENV]: 'worker-a' },
      })
      const linkedSame = await childLink(herdrSameCwd, 'child-1')
      expect(linkedSame).not.toBe('stale')
      expect(linkedSame && typeof linkedSame === 'object' ? linkedSame.link : undefined).toEqual({
        sender: 'parent-sess',
        thread: 'thr_parent',
      })

      // 3. Herdr subagent in git worktree discovers parent via shared git-common-dir!
      const herdrWorktree = fakeHost({
        dataDir,
        cwd: worktree,
        env: { [HERDR_SUBAGENT_ID_ENV]: 'sub-2', [HERDR_SUBAGENT_NAME_ENV]: 'worker-wt' },
      })
      const linkedWt = await childLink(herdrWorktree, 'child-2')
      expect(linkedWt).not.toBe('stale')
      expect(linkedWt && typeof linkedWt === 'object' ? linkedWt.link : undefined).toEqual({
        sender: 'parent-sess',
        thread: 'thr_parent',
      })

      // 4. Explicit DELTA_PI_PARENT env still wins when present
      const explicitEnv = fakeHost({
        dataDir,
        cwd: repo,
        env: { [PARENT_ENV]: JSON.stringify({ sender: 'parent-sess', thread: 'thr_parent' }) },
      })
      expect(await childLink(explicitEnv, 'child-3')).toMatchObject({
        link: { sender: 'parent-sess', thread: 'thr_parent' },
      })

      // 5. withdrawParent cleans up bridge files
      withdrawParent(parentHost)
      expect(readActiveParentBridge(herdrSameCwd, 'child-1')).toBeUndefined()
      expect(readActiveParentBridge(herdrWorktree, 'child-2')).toBeUndefined()
      forgetContract('parent-sess')
      expect(await childLink(herdrSameCwd, 'child-1')).toBeUndefined()
      expect(await childLink(herdrWorktree, 'child-2')).toBeUndefined()
      // Verify parent binding wasn't corrupted
      expect(await parentHost.store.get(key('parent-sess'))).toBeDefined()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('P0 #4: zero pi.setActiveTools KV cache busting + Delta env exports', () => {
  test('never calls pi.setActiveTools across startup, share, pause, and prompt transitions', async () => {
    const kit = await startDelta({ policy: { mode: 'manual' }, start: false })
    try {
      const setActiveCalls: string[][] = []
      const origRegister = kit.pi.start.bind(kit.pi)
      // Spy on setActiveTools via activeTools setter / wrapping FakePi runtime api by observing activeTools & spying directly
      const baseActive = [...kit.pi.activeTools]
      // Observe any direct mutation of activeTools through setActiveTools by installing a property trap on FakePi.activeTools
      let currentTools = [...baseActive]
      Object.defineProperty(kit.pi, 'activeTools', {
        configurable: true,
        get: () => currentTools,
        set: (next: string[]) => {
          setActiveCalls.push([...next])
          currentTools = next
        },
      })
      await origRegister()
      await kit.pi.prompt('hello before share')
      kit.pi.answers.push((dialog) => dialog.options?.find((opt) => opt.startsWith('Share with')))
      await kit.pi.command('delta', 'share')
      await kit.until(() => kit.thread()?.url, 'share to publish')
      await kit.pi.prompt('hello while shared')
      // Trigger a presence update with a remote collaborator and verify strict-hash env activates without touching activeTools
      const threadId = kit.thread()!.thread_id as string
      expect(kit.env[CURRENT_THREAD_ENV]).toBe(threadId)
      expect(kit.env[STRICT_EXTERNAL_HASH_ENV]).toBeUndefined()
      kit.world.remote(threadId, {
        type: 'presence',
        users: [{ user_id: 'brother-b', name: 'Brother B' }],
      })
      await kit.until(
        () => kit.env[STRICT_EXTERNAL_HASH_ENV] === '1',
        'strict external hash env on collaborator presence',
      )
      // Simulate a delivery pause and another prompt
      kit.world.fail('thread append', { times: 1, code: 'failed', retryable: false })
      await kit.pi.prompt('trigger pause')
      await kit.quiet()
      // Zero setActiveTools calls across the entire session lifecycle!
      expect(setActiveCalls).toEqual([])
      expect(currentTools).toEqual(baseActive)
      await kit.stop()
      expect(kit.env[CURRENT_THREAD_ENV]).toBeUndefined()
      expect(kit.env[STRICT_EXTERNAL_HASH_ENV]).toBeUndefined()
    } finally {
      await kit.stop()
    }
  })

  test('exports DELTA_CURRENT_THREAD_ID and JEITO_STRICT_EXTERNAL_HASH for bound and joined mounts', () => {
    const env: Record<string, string | undefined> = {}
    const host = fakeHost({ dataDir: '/tmp/unused', cwd: '/repo', env })
    syncSessionEnv(host, { session: 's1', thread: 'thr_abc', snapshot: true, next: 1, pending: [] }, false)
    expect(host.env.get(CURRENT_THREAD_ENV)).toBe('thr_abc')
    expect(host.env.get(STRICT_EXTERNAL_HASH_ENV)).toBeUndefined()

    syncSessionEnv(host, { session: 's1', thread: 'thr_abc', snapshot: true, next: 1, pending: [] }, true)
    expect(host.env.get(STRICT_EXTERNAL_HASH_ENV)).toBe('1')

    syncSessionEnv(
      host,
      { session: 's1', thread: 'thr_abc', joined: true, snapshot: true, next: 1, pending: [] },
      false,
    )
    expect(host.env.get(STRICT_EXTERNAL_HASH_ENV)).toBe('1')

    withdrawSessionEnv(host)
    expect(host.env.get(CURRENT_THREAD_ENV)).toBeUndefined()
    expect(host.env.get(STRICT_EXTERNAL_HASH_ENV)).toBeUndefined()
  })
})

describe('P0 #3: billion-context (compress) compatibility', () => {
  test('omits compress/decompress/search_context/acp_status tools and strips <acp> XML wrappers', () => {
    for (const tool of ['compress', 'decompress', 'search_context', 'acp_status']) {
      expect(OMITTED_TOOLS.has(tool)).toBe(true)
    }
    expect(stripAcpTags('<acp tokens="1.0K" type="text" time="2026-11-30 17:30:43">m00001</acp>\nHello world')).toBe(
      'Hello world',
    )
    expect(cleanTitle('<acp tokens="2.4K" type="text" time="2026-11-30 17:30:43">m00001</acp>\nFix the bug')).toBe(
      'Fix the bug',
    )

    const assistant = recordedMessage(
      message({
        role: 'assistant',
        content: [
          { type: 'text', text: '<acp tokens="1.2K" type="text" time="2026-11-30 17:30:43">m00002</acp>\nDone.' },
          { type: 'toolCall', id: 'tc-compress', name: 'compress', arguments: { content: 'm00001-m00005 summary' } },
          { type: 'toolCall', id: 'tc-status', name: 'acp_status', arguments: {} },
          { type: 'toolCall', id: 'tc-read', name: 'read', arguments: { path: 'src/a.ts' } },
        ],
      }),
    )!
    const updates = messageUpdates(assistant, 'sess:e1')
    expect(updates.map((u) => [u.sessionUpdate, u.name ?? (u.content as { text: string }[])[0]?.text])).toEqual([
      ['agent_message', 'Done.'],
      ['tool_call_update', 'read'],
    ])

    for (const toolName of ['compress', 'decompress', 'search_context', 'acp_status']) {
      const result = recordedMessage(
        message({
          role: 'toolResult',
          toolCallId: `tc-${toolName}`,
          toolName,
          content: [{ type: 'text', text: 'internal proxy output' }],
          details: undefined,
          isError: false,
        }),
      )!
      expect(messageUpdates(result, `sess:res-${toolName}`)).toEqual([])
    }
  })

  test('continues recording cleanly when billion-context compaction shrinks entries from 10 -> 4 without overwriting earlier messageIds', async () => {
    const base = mkdtempSync(join(tmpdir(), 'jeito-delta-compact-'))
    try {
      const dataDir = join(base, 'delta')
      useDataDirectory(dataDir)
      const sessionId = 'sess-compact-1'
      let committedEntries: { id: string; message: AgentMessage }[] = []
      const host = fakeHost({ dataDir, cwd: base })
      host.session.id = () => sessionId
      host.session.committed = () => [...committedEntries]

      // Seed an active shared binding (snapshot already taken) with zero prior entries
      const initial = { session: sessionId, snapshot: true, next: 1, pending: [] }
      await save(host, initial)
      stateFor(sessionId).binding = initial
      recordFromNow(host)

      // Push 10 entries (5 user/assistant turns, including <acp> wrappers and a compress call/result)
      for (let i = 1; i <= 4; i++) {
        committedEntries.push({
          id: `e-u-${i}`,
          message: message({
            role: 'user',
            content: `<acp tokens="0.5K" type="text" time="2026-11-30 17:30:0${i}">m0000${i}</acp>\nTurn ${i}`,
          }),
        })
        committedEntries.push({
          id: `e-a-${i}`,
          message: message({
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: `<acp tokens="0.3K" type="text" time="2026-11-30 17:30:0${i}">m0001${i}</acp>\nReply ${i}`,
              },
            ],
          }),
        })
      }
      committedEntries.push(
        {
          id: 'e-compress-call',
          message: message({
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call-cmp', name: 'compress', arguments: { content: 'fold' } }],
          }),
        },
        {
          id: 'e-compress-res',
          message: message({
            role: 'toolResult',
            toolCallId: 'call-cmp',
            toolName: 'compress',
            content: [{ type: 'text', text: 'Compressed' }],
            details: undefined,
            isError: false,
          }),
        },
      )
      expect(committedEntries).toHaveLength(10)
      await recordCommitted(host)

      const beforeCompact = await load(host, sessionId)
      expect(beforeCompact.pending).toHaveLength(8) // 4 user + 4 assistant; compress call + result omitted!
      expect(beforeCompact.recordedEntryIds).toHaveLength(10)

      // Simulate billion-context compaction shrinking committed entries from 10 -> 4 (retaining recent IDs)
      committedEntries = committedEntries.slice(6) // 4 entries: e-u-4, e-a-4, e-compress-call, e-compress-res
      expect(committedEntries).toHaveLength(4)

      // Now a new turn (entries 5 and 6) arrives AFTER compaction!
      committedEntries.push(
        {
          id: 'e-u-5',
          message: message({
            role: 'user',
            content: '<acp tokens="0.2K" type="text" time="2026-11-30 17:31:00">m00020</acp>\nPost-compaction prompt',
          }),
        },
        {
          id: 'e-a-5',
          message: message({
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: '<acp tokens="0.2K" type="text" time="2026-11-30 17:31:01">m00021</acp>\nPost-compaction reply',
              },
            ],
          }),
        },
      )
      await recordCommitted(host)

      const afterCompact = await load(host, sessionId)
      // Exactly 2 new records staged (sequences 9 and 10); earlier entries were NOT re-emitted!
      expect(afterCompact.pending).toHaveLength(10)
      const stagedLines = afterCompact.pending.map((entry) => JSON.parse(readFileSync(entry.files[0]!, 'utf8')))
      const messageIds = stagedLines.map((row) => row.update.messageId)
      expect(new Set(messageIds).size).toBe(10)
      expect(stagedLines.at(-2).update.content).toEqual([{ type: 'text', text: 'Post-compaction prompt' }])
      expect(stagedLines.at(-1).update.content).toEqual([{ type: 'text', text: 'Post-compaction reply' }])
      const allText = JSON.stringify(stagedLines)
      expect(allText).not.toContain('<acp ')
      expect(allText).not.toContain('compress')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('P0 #1: outbox secret redaction firewall + pre-share tracked-secret refusal', () => {
  test('redacts PEM keys, sk-*, gh*, ya29.*, Bearer tokens, URL credentials, and secret env assignments in outbox records', async () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----'
    const sk = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456'
    const ghp = 'ghp_1234567890abcdefghij1234567890abcd'
    const ghs = 'ghs_abcdef1234567890abcdef1234567890'
    const ya29 = 'ya29.a0AfH6SMC_fake_google_oauth_token_987654'
    const bearer = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fakePayload.sig'
    const urlCred = 'postgres://admin:superSecretPass123@db.internal:5432/prod'
    const envAssign = [
      'OPENAI_API_KEY=plain_secret_value_123',
      'STRIPE_SECRET="quoted secret value"',
      'AUTH_TOKEN: my_token_999',
      'DATABASE_URL=postgres://u:p@host/db',
    ].join('\n')

    const sample = [pem, sk, ghp, ghs, ya29, bearer, urlCred, envAssign, 'safe: https://example.com/docs'].join('\n')
    const redacted = redactText(sample)
    expect(redacted).not.toContain('MIIEowIBAAKCAQEA')
    expect(redacted).not.toContain(sk)
    expect(redacted).not.toContain(ghp)
    expect(redacted).not.toContain(ghs)
    expect(redacted).not.toContain(ya29)
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(redacted).not.toContain('superSecretPass123')
    expect(redacted).not.toContain('plain_secret_value_123')
    expect(redacted).not.toContain('quoted secret value')
    expect(redacted).not.toContain('my_token_999')
    expect(redacted).not.toContain('postgres://u:p@host/db')
    expect(redacted).toContain('https://example.com/docs')

    // Verify image base64 payload stays intact while sensitive keys & tool payloads are redacted on disk in outbox
    const base = mkdtempSync(join(tmpdir(), 'jeito-delta-redact-'))
    try {
      const dataDir = join(base, 'delta')
      useDataDirectory(dataDir)
      const host = fakeHost({ dataDir, cwd: base })
      const binding = { next: 1, pending: [] as { sequence: number; files: string[]; digest: string }[] }
      await stageOutboxRecord(host, 'sess-redact', binding, {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-secret',
          status: 'completed',
          rawInput: { command: `curl -H "Authorization: ${bearer}" ${urlCred}`, MY_API_KEY: 'raw_key_val' },
          rawOutput: { stdout: `<acp tokens="1.0K">m00001</acp>\n${sk}\n${ghp}\n${pem}` },
          content: [
            { type: 'content', content: { type: 'text', text: `Token: ${ya29}` } },
            { type: 'content', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } },
          ],
        },
      })
      const diskText = readFileSync(binding.pending[0]!.files[0]!, 'utf8')
      expect(diskText).not.toContain(sk)
      expect(diskText).not.toContain(ghp)
      expect(diskText).not.toContain(ya29)
      expect(diskText).not.toContain('MIIEowIBAAKCAQEA')
      expect(diskText).not.toContain('superSecretPass123')
      expect(diskText).not.toContain('raw_key_val')
      expect(diskText).not.toContain('<acp ')
      expect(diskText).toContain('"data":"AAAA"')
      const sanitized = redactUpdate({
        sessionUpdate: 'user_message',
        messageId: 'm1',
        content: [{ type: 'text', text: `DATABASE_URL=${urlCred}` }],
      })
      expect(JSON.stringify(sanitized)).not.toContain('superSecretPass123')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('detects tracked-but-gitignored secret filenames and refuses /delta-share before upload', async () => {
    expect(isSecretFilename('.env')).toBe(true)
    expect(isSecretFilename('apps/api/.env.local')).toBe(true)
    expect(isSecretFilename('certs/server.pem')).toBe(true)
    expect(isSecretFilename('deploy.key')).toBe(true)
    expect(isSecretFilename('gcp-credentials.json')).toBe(true)
    expect(isSecretFilename('config/auth.json')).toBe(true)
    expect(isSecretFilename('src/index.ts')).toBe(false)
    expect(isSecretFilename('package.json')).toBe(false)

    const kit = await startDelta({ policy: { mode: 'manual' } })
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: kit.world.checkout, stdio: 'pipe' })
      writeFileSync(join(kit.world.checkout, '.gitignore'), '.env*\n*.pem\nauth.json\n')
      writeFileSync(join(kit.world.checkout, '.env.local'), 'SECRET_TOKEN=topsecret\n')
      git('add', '.gitignore')
      git('add', '-f', '.env.local')
      git('commit', '-qm', 'track ignored secret')

      const host = fakeHost({ dataDir: join(kit.world.agentDir, 'delta'), cwd: kit.world.checkout })
      host.process.run = async (argv, init) => ({
        stdout: execFileSync(argv[0]!, argv.slice(1), { cwd: init?.cwd, encoding: 'utf8' }),
        stderr: '',
        exitCode: 0,
        isStdoutTruncated: false,
        isStderrTruncated: false,
      })
      expect(await trackedIgnoredSecrets(host, kit.world.checkout)).toEqual(['.env.local'])

      await kit.pi.command('delta', 'share')
      await kit.until(
        () => kit.pi.noticeTexts().some((text) => text.includes('.env.local') && text.includes('git rm --cached')),
        'tracked-secret share refusal',
      )
      // Refused before asking audience or creating/uploading any thread!
      expect(kit.pi.dialogs.filter((dialog) => dialog.title.includes('Who should see'))).toEqual([])
      expect(kit.thread()).toBeUndefined()
    } finally {
      await kit.stop()
    }
  })
})

function fakeHost(options: {
  dataDir: string
  cwd: string
  env?: Record<string, string | undefined>
  now?: () => number
  run?: Host['process']['run']
}): Host {
  const envMap = new Map<string, string | undefined>(Object.entries(options.env ?? {}))
  return {
    pi: {} as Host['pi'],
    dataDir: options.dataDir,
    plugin: { name: 'jeito-delta-pi', version: '0.1.0', root: '/tmp' },
    clock: {
      now: options.now ?? (() => Date.now()),
      after: () => ({ cancel() {} }),
      sleep: async () => {},
    },
    process: {
      run:
        options.run ??
        (async () => ({ stdout: '', stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false })),
      spawn: () => {
        throw new Error('unexpected spawn')
      },
    },
    store: fileStore(join(options.dataDir, 'store')),
    launch: { command: ['pi'], args: [], cwd: options.cwd },
    env: {
      windows: () => false,
      get: (name) => envMap.get(name),
      set: (name, value) => {
        if (value === undefined) envMap.delete(name)
        else envMap.set(name, value)
      },
    },
    session: {
      id: () => 'sess',
      cwd: () => options.cwd,
      file: () => undefined,
      interactive: () => false,
      terminal: () => false,
      messages: () => [],
      committed: () => [],
      holds: () => false,
      customMessages: () => [],
      turns: () => 0,
      name: () => undefined,
      idle: () => true,
      create: async () => '',
    },
    turn: { abort() {} },
    ui: {
      ask: async () => undefined,
      note() {},
      notify() {},
      status() {},
      debug() {},
      invalidate() {},
      copy: async () => true,
      open: async () => true,
    },
  }
}
