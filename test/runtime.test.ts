import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { AcpProcessRuntime } from '../src/acp/runtime.js'
import { terminateProcessTree } from '../src/process-tree.js'

test('permission requests remain pending after invalid input and accept an option', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(driver(), sink as any)
    const response = (runtime as any).requestPermission({
        toolCall: {
            toolCallId: 'tool-1',
            title: 'Write package.json'
        },
        options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Reject', kind: 'reject_once' }
        ]
    })
    assert.equal(sink.state, 'permission_required')
    assert.equal(sink.pendingRequest?.options?.[0].id, 'allow')
    await assert.rejects(() => runtime.respondPending('not-an-option'), /option id\/name/)
    assert.equal(sink.state, 'permission_required')
    assert.equal(sink.pendingRequest?.id, (runtime as any).pending.request.id)

    await assert.rejects(
        () =>
            runtime.respondPending({
                requestId: 'stale-request',
                optionId: 'allow'
            }),
        /no longer matches/
    )
    assert.equal(sink.state, 'permission_required')

    await runtime.respondPending({
        requestId: sink.pendingRequest.id,
        optionId: 'allow'
    })
    assert.deepEqual(await response, {
        outcome: { outcome: 'selected', optionId: 'allow' }
    })
    assert.equal(sink.state, 'running')
    assert.equal(sink.pendingRequest, undefined)

    const acceptSink = createSink()
    const acceptRuntime = new AcpProcessRuntime(driver(), acceptSink as any)
    const accepted = (acceptRuntime as any).requestPermission({
        toolCall: { toolCallId: 'tool-2', title: 'Run tests' },
        options: [
            { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' }
        ]
    })
    await acceptRuntime.respondPending({
        requestId: acceptSink.pendingRequest.id,
        action: 'accept'
    })
    assert.deepEqual(await accepted, {
        outcome: { outcome: 'selected', optionId: 'allow' }
    })
})

test('allow permission policy selects allow-once without creating a pending request', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(
        { ...driver(), permissionPolicy: 'allow' },
        sink as any
    )
    const response = (runtime as any).requestPermission({
        toolCall: {
            toolCallId: 'tool-always-allow',
            title: 'Write report.svg'
        },
        options: [
            {
                optionId: 'allow-always',
                name: 'Always allow',
                kind: 'allow_always'
            },
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Reject', kind: 'reject_once' }
        ]
    })

    assert.deepEqual(response, {
        outcome: { outcome: 'selected', optionId: 'allow-once' }
    })
    assert.equal(sink.pendingRequest, undefined)
    assert.equal(sink.state, 'created')
})

test('implicit acceptance never selects permanent permission; explicit selection remains supported', async () => {
    const options = [{ optionId: 'always', name: 'Always', kind: 'allow_always' }]
    const automatic = new AcpProcessRuntime({ ...driver(), permissionPolicy: 'allow' }, createSink() as any)
    assert.deepEqual((automatic as any).requestPermission({ toolCall: { toolCallId: 't' }, options }), { outcome: { outcome: 'cancelled' } })
    const sink = createSink()
    const manual = new AcpProcessRuntime(driver(), sink as any)
    const response = (manual as any).requestPermission({ toolCall: { toolCallId: 't' }, options })
    await assert.rejects(manual.respondPending({ requestId: sink.pendingRequest.id, action: 'accept' }), /explicit optionId/)
    assert.equal(sink.state, 'permission_required')
    await manual.respondPending({ requestId: sink.pendingRequest.id, action: 'accept', optionId: 'always' })
    assert.deepEqual(await response, { outcome: { outcome: 'selected', optionId: 'always' } })
    const onceSink = createSink()
    const once = new AcpProcessRuntime(driver(), onceSink as any)
    const preferred = (once as any).requestPermission({ toolCall: { toolCallId: 't' }, options: [...options, { optionId: 'once', name: 'Once', kind: 'allow_once' }] })
    await once.respondPending({ requestId: onceSink.pendingRequest.id, action: 'accept' })
    assert.deepEqual(await preferred, { outcome: { outcome: 'selected', optionId: 'once' } })
    for (const [permanentId, onceId] of [['ALLOWED', 'allowed'], ['always', '1'], ['choice', ' choice ']]) {
        const opaqueSink = createSink()
        const opaque = new AcpProcessRuntime(driver(), opaqueSink as any)
        const result = (opaque as any).requestPermission({ toolCall: { toolCallId: 't' }, options: [
            { optionId: permanentId, name: 'Permanent', kind: 'allow_always' },
            { optionId: onceId, name: 'Once', kind: 'allow_once' }
        ] })
        await opaque.respondPending({ requestId: opaqueSink.pendingRequest.id, optionId: onceId })
        assert.deepEqual(await result, { outcome: { outcome: 'selected', optionId: onceId } })
    }
})

test('a canceled prompt cannot overwrite the terminal canceled state', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(driver(), sink as any)
    let finish!: (value: unknown) => void
    ;(runtime as any).connection = {
        agent: {
            request: () => new Promise((resolve) => {
                finish = resolve
            })
        }
    }
    const prompt = runtime.prompt('Work')
    await Promise.resolve()
    sink.setState('canceled')
    finish({ stopReason: 'end_turn' })
    await prompt
    assert.equal(sink.state, 'canceled')
    assert.equal(sink.states.includes('completed'), false)
})

test('only ACP end_turn creates a verified completion proof', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(driver(), sink as any)
    ;(runtime as any).connection = {
        agent: {
            async request() {
                sink.appendOutput('Work completed.')
                return { stopReason: 'end_turn' }
            }
        }
    }

    await runtime.prompt('Work')
    assert.equal(sink.state, 'completed')
    assert.deepEqual(sink.completion, {
        source: 'acp_prompt_response',
        stopReason: 'end_turn'
    })
})

test('captures a Hermes MEDIA marker as an artifact before completing the turn', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'nexus-media-marker-'))
    const skillDirectory = path.join(directory, 'skill')
    const workspace = path.join(directory, 'workspace')
    const file = path.join(skillDirectory, 'wangjunkai.pptx')
    await mkdir(skillDirectory, { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(file, 'pptx-bytes')
    const sink = createSink()
    // The deliverable sits outside the session workspace but inside a configured
    // root, which is the skill-directory layout this feature exists for.
    const runtime = mediaRuntime(sink, `PPT 已完成。\nMEDIA:${file}\n`, [
        await realpath(directory)
    ], workspace)

    try {
        await runtime.prompt('做个 PPT')
        assert.equal(sink.state, 'completed')
        assert.equal(sink.output, 'PPT 已完成。')
        assert.equal(sink.artifacts.length, 1)
        assert.match(sink.artifacts[0].id, /^media:/)
        const artifact = sink.artifacts[0]
        assert.equal(artifact.name, 'wangjunkai.pptx')
        assert.equal(artifact.filename, 'wangjunkai.pptx')
        assert.equal(
            artifact.mediaType,
            'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        )
        // Deliverables are copied from disk by the artifact store: the marker
        // must not be inlined as base64, and the client downloads the payload.
        assert.equal(artifact.bytesBase64, undefined)
        assert.equal(artifact.sourcePath, await realpath(file))
        assert.equal(artifact.metadata?.source, 'acp_media_marker')
        assert.equal(artifact.metadata?.size, 10)
        assert.match(String(artifact.description), /artifacts\/\{artifactId\}/)
        assert.equal(sink.events.some((event) => event.type === 'artifact'), true)
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})

test('refuses a MEDIA marker outside every configured root', async () => {
    const allowed = await mkdtemp(path.join(os.tmpdir(), 'nexus-media-allowed-'))
    const outside = await mkdtemp(path.join(os.tmpdir(), 'nexus-media-outside-'))
    const secret = path.join(outside, 'credentials.txt')
    await writeFile(secret, 'host-credential')
    const sink = createSink()
    const runtime = mediaRuntime(sink, `Done.\nMEDIA:${secret}\n`, [await realpath(allowed)])

    try {
        await runtime.prompt('declare the file')
        assert.equal(sink.artifacts.length, 0)
        assert.equal(sink.state, 'completed')
        assert.equal(
            JSON.stringify(sink.artifacts).includes('host-credential'),
            false,
            'the file contents must not reach the artifact list'
        )
        assert.match(terminalText(sink), /outside the configured allowlist/)
    } finally {
        await rm(allowed, { recursive: true, force: true })
        await rm(outside, { recursive: true, force: true })
    }
})

test('refuses a file: URL MEDIA marker outside every configured root', async () => {
    const allowed = await mkdtemp(path.join(os.tmpdir(), 'nexus-media-url-allowed-'))
    const outside = await mkdtemp(path.join(os.tmpdir(), 'nexus-media-url-outside-'))
    const secret = path.join(outside, 'id_rsa')
    await writeFile(secret, 'private-key')
    const sink = createSink()
    const runtime = mediaRuntime(
        sink,
        `Done.\nMEDIA:${pathToFileURL(secret).toString()}\n`,
        [await realpath(allowed)]
    )

    try {
        await runtime.prompt('declare the file')
        assert.equal(sink.artifacts.length, 0)
        assert.equal(sink.state, 'completed')
        assert.equal(JSON.stringify(sink.artifacts).includes('private-key'), false)
        assert.match(terminalText(sink), /outside the configured allowlist/)
    } finally {
        await rm(allowed, { recursive: true, force: true })
        await rm(outside, { recursive: true, force: true })
    }
})

test('attaches at most eight MEDIA markers and reports the rest', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'nexus-media-cap-'))
    const lines = ['Done.']
    try {
        for (let index = 0; index < 10; index += 1) {
            const file = path.join(directory, `part-${index}.txt`)
            await writeFile(file, `bytes-${index}`)
            lines.push(`MEDIA:${file}`)
        }
        const sink = createSink()
        const runtime = mediaRuntime(sink, `${lines.join('\n')}\n`, [await realpath(directory)])
        await runtime.prompt('declare ten files')

        assert.equal(sink.artifacts.length, 8)
        assert.equal(sink.state, 'completed')
        assert.match(terminalText(sink), /Ignored 2 MEDIA marker/)
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})

test('ACP token and turn limits are incomplete rather than successful', async () => {
    for (const stopReason of ['max_tokens', 'max_turn_requests']) {
        const sink = createSink()
        const runtime = new AcpProcessRuntime(driver(), sink as any)
        ;(runtime as any).connection = {
            agent: {
                async request() {
                    sink.appendOutput('Partial output')
                    return { stopReason }
                }
            }
        }

        await runtime.prompt('Work')
        assert.equal(sink.state, 'failed')
        assert.match(sink.error || '', new RegExp(stopReason))
        assert.equal(sink.completion, undefined)
    }
})

test('cancel remains terminal when the ACP notification fails', async () => {
    const sink = createSink()
    sink.state = 'running'
    const runtime = new AcpProcessRuntime(driver(), sink as any)
    let closed = false
    ;(runtime as any).connection = {
        agent: {
            async notify() {
                throw new Error('connection closed')
            }
        },
        close() {
            closed = true
        }
    }
    await runtime.cancel()
    assert.equal(sink.state, 'canceled')
    assert.equal(closed, true)
    assert.match(String(sink.events[0]?.data?.text), /connection closed/)
})

test('Agent process disposal is bounded and reaches a terminal child process', async () => {
    const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => undefined, 1000)'],
        {
            detached: process.platform !== 'win32',
            stdio: 'ignore'
        }
    )
    assert.ok(child.pid)

    await terminateProcessTree(child, {
        ownsProcessGroup: process.platform !== 'win32',
        graceMs: 100
    })

    assert.equal(child.exitCode !== null || child.signalCode !== null, true)
})

test('a timed out permission request remains failed after the prompt returns', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(
        { ...driver(), permissionTimeoutMs: 5 },
        sink as any
    )
    ;(runtime as any).connection = {
        agent: {
            async request() {
                await (runtime as any).requestPermission({
                    toolCall: {
                        toolCallId: 'tool-timeout',
                        title: 'Write package.json'
                    },
                    options: [
                        {
                            optionId: 'deny',
                            name: 'Reject',
                            kind: 'reject_once'
                        }
                    ]
                })
                return { stopReason: 'end_turn' }
            }
        }
    }

    await runtime.prompt('Work')
    assert.equal(sink.state, 'failed')
    assert.equal(sink.states.includes('completed'), false)
})

test('chunks and flushes stderr that does not contain newlines', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(driver(), sink as any, 8)
    const stderr = new PassThrough()
    ;(runtime as any).captureStderr({ stderr })
    const ended = new Promise<void>((resolve) => stderr.once('end', resolve))
    const output = 'abcdefghijklmnopqrstuvwxyz'

    stderr.end(output)
    await ended

    const chunks = sink.events
        .filter((event) => event.type === 'terminal_output')
        .map((event) => String(event.data?.text || ''))
    assert.ok(chunks.length > 1)
    assert.ok(chunks.every((chunk) => chunk.length <= 8))
    assert.equal(chunks.join(''), output)
})

test('captures image content from ACP tool updates as an artifact', () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(driver(), sink as any)

    ;(runtime as any).sessionUpdate({
        update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-image',
            title: 'Read /tmp/opencode-image.png',
            content: [
                {
                    type: 'content',
                    content: {
                        type: 'image',
                        mimeType: 'image/png',
                        data: 'aGVsbG8='
                    }
                }
            ]
        }
    })

    assert.deepEqual(sink.artifacts, [
        {
            id: 'tool:tool-image:0',
            name: 'opencode-image.png',
            filename: 'opencode-image.png',
            mediaType: 'image/png',
            bytesBase64: 'aGVsbG8=',
            url: undefined,
            metadata: { sourceId: 'tool:tool-image:0' }
        }
    ])
})

test('maps supported ACP image input to an inline prompt block', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(driver(), sink as any)
    ;(runtime as any).promptCapabilities = { image: true }
    const blocks = await (runtime as any).promptBlocks('看这张图', [
        {
            id: 'input-1',
            name: '截图.png',
            mediaType: 'image/png',
            bytes: Buffer.from([0, 255, 1])
        }
    ])
    assert.deepEqual(blocks[0], { type: 'text', text: '看这张图' })
    assert.match(String((blocks[1] as any).text), /agent_nexus_completion_contract/)
    assert.deepEqual(blocks[2], {
        type: 'image',
        data: Buffer.from([0, 255, 1]).toString('base64'),
        mimeType: 'image/png'
    })
})

function driver() {
    return {
        id: 'opencode',
        name: 'OpenCode',
        command: 'opencode',
        args: ['acp'],
        env: {},
        permissionPolicy: 'ask' as const,
        permissionTimeoutMs: 1000,
        async probe() {
            throw new Error('not used')
        },
        spawn() {
            throw new Error('not used')
        }
    }
}

function createSink() {
    return {
        state: 'created' as string,
        acpSessionId: 'acp-1',
        pendingRequest: undefined as any,
        completion: undefined as any,
        output: '',
        error: undefined as string | undefined,
        states: [] as string[],
        events: [] as Array<{ type: string; data: any }>,
        artifacts: [] as any[],
        setAcpSessionId(id: string) {
            this.acpSessionId = id
        },
        setState(state: string, error?: string) {
            this.state = state
            this.error = error
            this.states.push(state)
        },
        completeTurn(proof: any) {
            this.completion = structuredClone(proof)
            this.setState('completed')
            return true
        },
        appendOutput(text: string) {
            this.output += text
        },
        replaceOutput(text: string) {
            this.output = text
        },
        addArtifact(artifact: any) {
            this.artifacts.push(structuredClone(artifact))
        },
        setPending(request: any) {
            this.pendingRequest = structuredClone(request)
            this.setState(request.kind === 'permission' ? 'permission_required' : 'input_required')
        },
        clearPending() {
            this.pendingRequest = undefined
        },
        emit(type: string, data?: unknown) {
            this.events.push({ type, data })
        }
    }
}

function mediaRuntime(
    sink: ReturnType<typeof createSink>,
    text: string,
    roots: string[],
    workspace?: string
) {
    const runtime = new AcpProcessRuntime(driver(), sink as any)
    ;(runtime as any).workspace = workspace
    ;(runtime as any).allowedRoots = roots
    ;(runtime as any).connection = {
        agent: {
            async request() {
                ;(runtime as any).sessionUpdate({
                    update: {
                        sessionUpdate: 'agent_message_chunk',
                        messageId: 'assistant-1',
                        content: { type: 'text', text }
                    }
                })
                return { stopReason: 'end_turn' }
            }
        }
    }
    return runtime
}

function terminalText(sink: ReturnType<typeof createSink>) {
    return sink.events
        .filter((event) => event.type === 'terminal_output')
        .map((event) => String(event.data?.text || ''))
        .join('\n')
}

test('a long blocking tool call does not trip the ACP stall watchdog', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(
        { ...driver(), config: { stallTimeoutMs: 100 } } as any,
        sink as any,
        16 * 1024,
        10_000
    )
    ;(runtime as any).workspace = os.tmpdir()
    ;(runtime as any).connection = {
        agent: {
            async request() {
                // The agent announces the tool call, then stays silent for far
                // longer than the stall window while it actually runs.
                ;(runtime as any).sessionUpdate({
                    update: {
                        sessionUpdate: 'tool_call',
                        toolCallId: 'tool-1',
                        title: 'terminal',
                        status: 'in_progress'
                    }
                })
                await new Promise((resolve) => setTimeout(resolve, 500))
                ;(runtime as any).sessionUpdate({
                    update: {
                        sessionUpdate: 'tool_call_update',
                        toolCallId: 'tool-1',
                        status: 'completed'
                    }
                })
                ;(runtime as any).sessionUpdate({
                    update: {
                        sessionUpdate: 'agent_message_chunk',
                        messageId: 'assistant-1',
                        content: { type: 'text', text: 'done' }
                    }
                })
                return { stopReason: 'end_turn' }
            }
        }
    }

    await runtime.prompt('run the slow command')

    assert.equal(sink.state, 'completed')
    assert.equal(sink.error, undefined)
    assert.equal((runtime as any).activeToolCalls.size, 0)
})

test('silence without an in-flight tool call still trips the ACP stall watchdog', async () => {
    const sink = createSink()
    const runtime = new AcpProcessRuntime(
        { ...driver(), config: { stallTimeoutMs: 100 } } as any,
        sink as any,
        16 * 1024,
        10_000
    )
    ;(runtime as any).workspace = os.tmpdir()
    ;(runtime as any).connection = {
        agent: {
            async request() {
                await new Promise((resolve) => setTimeout(resolve, 500))
                return { stopReason: 'end_turn' }
            }
        }
    }

    await runtime.prompt('do nothing')

    assert.equal(sink.state, 'failed')
    assert.match(String(sink.error), /stalled: no protocol progress/)
})
