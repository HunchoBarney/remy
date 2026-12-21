import Foundation
import Testing
@testable import RemyCode

@Suite(.timeLimit(.minutes(1)))
struct CodexTests {
    private let root = try! CanonicalPath.resolve(FileManager.default.temporaryDirectory).appendingPathComponent(UUID().uuidString)
    private var work: URL { root.appendingPathComponent("work space") }
    private var home: URL { root.appendingPathComponent("private") }
    private var binary: URL { root.appendingPathComponent("codex") }

    private func fixture(token: String = "synthetic-marker") throws -> CodexClient {
        try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
        let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        try FileManager.default.copyItem(at: package.appendingPathComponent("Schemas/codex-0.179.0.json"),
                                         to: root.appendingPathComponent("schema.json"))
        try Data(fake.utf8).write(to: binary)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: binary.path)
        return CodexClient(executable: binary, home: home, accessToken: token)
    }

    private func cleanUp() { try? FileManager.default.removeItem(at: root) }

    @Test func streamsAndRoutesApprovals() async throws {
        let client = try fixture()
        defer { cleanUp() }
        var events: [CodexEvent] = []
        var decisions: [String] = []
        for await event in await client.start(.init(cwd: work, prompt: "stream", mode: .workspaceWrite)) {
            events.append(event)
            if case .approval(let approval) = event {
                #expect(!["11", "12"].contains(approval.id))
                #expect(!decisions.contains(approval.id))
                #expect(approval.cwd == work.path)
                #expect(approval.scope.contains("outside"))
                if decisions.isEmpty {
                    #expect(approval.command == "make test")
                    #expect(approval.reason == "Run tests")
                } else {
                    #expect(approval.changes?.contains("hello.swift") == true)
                    #expect(approval.changes?.contains("+hello") == true)
                }
                #expect(await !client.answer(id: "11", allow: true))
                #expect(await client.answer(id: approval.id, allow: decisions.isEmpty))
                #expect(await !client.answer(id: approval.id, allow: true))
                decisions.append(approval.id)
            }
        }
        #expect(decisions.count == 2)
        #expect(events.first == .thread("t1"))
        #expect(events.contains(.delta("hi 🐣")))
        #expect(events.filter { $0 == .delta("hi 🐣") }.count == 1)
        #expect(events.contains(.output("ok\n")))
        #expect(events.contains(.diff("--- a\n+++ b")))
        #expect(events.contains { if case .step(let step) = $0 { step.contains("make test") } else { false } })
        #expect(events.compactMap { if case .resolved(let id) = $0 { id } else { nil } } == decisions)
        #expect(events.last == .finished(.completed))
        #expect(!String(describing: events).contains("private-data"))
    }

    @Test func resumeIgnoresHistoryAndOtherTurns() async throws {
        let client = try fixture()
        defer { cleanUp() }
        let stream = await client.start(.init(cwd: work, prompt: "resume", threadID: "old"))
        let events = await stream.reduce(into: []) { $0.append($1) }
        #expect(events == [.thread("old"), .delta("final only"), .finished(.completed)])
    }

    @Test func rejectsStaleAndUnsupportedRequests() async throws {
        let client = try fixture()
        defer { cleanUp() }
        var events: [CodexEvent] = []
        var id: String?
        for await event in await client.start(.init(cwd: work, prompt: "stale")) {
            events.append(event)
            if case .approval(let approval) = event {
                #expect(id == nil)
                id = approval.id
            } else if case .resolved(let resolved) = event {
                #expect(id == resolved)
                #expect(await !client.answer(id: resolved, allow: true))
            }
        }
        #expect(id != nil)
        #expect(events.count == 4)
        #expect(events.last == .finished(.completed))
    }

    @Test(arguments: [
        ("crash", CodexOutcome.crashed), ("malformed", .crashed), ("oversized", .crashed),
        ("limit", .limitReached), ("expired", .authenticationRequired), ("failed", .failed),
        ("interrupted", .stopped), ("rpc", .authenticationRequired), ("mismatch", .unsupported),
        ("wrong-version", .unsupported), ("retry", .completed), ("leak", .crashed),
    ])
    func terminal(prompt: String, expected: CodexOutcome) async throws {
        let client = try fixture()
        defer { cleanUp() }
        try Data(prompt.utf8).write(to: root.appendingPathComponent("scenario"))
        let events = await client.start(.init(cwd: work, prompt: prompt)).reduce(into: []) { $0.append($1) }
        #expect(events.last == .finished(expected))
        #expect(events.filter { if case .finished = $0 { true } else { false } }.count == 1)
        #expect(!String(describing: events).contains("private-data"))
        #expect(!String(describing: events).contains("synthetic-marker"))
        if prompt == "wrong-version" || prompt == "mismatch" {
            #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("sent").path))
        }
    }

    @Test(arguments: ["stop", "stubborn"])
    func interruptsThenConfirmsExit(_ prompt: String) async throws {
        let client = try fixture()
        defer { cleanUp() }
        var events: [CodexEvent] = []
        for await event in await client.start(.init(cwd: work, prompt: prompt)) {
            events.append(event)
            if event == .delta("ready") {
                #expect(await client.stop())
                #expect(await client.stop())
                let pid = try #require(Int32(String(contentsOf: root.appendingPathComponent("interrupted"), encoding: .utf8)))
                #expect(kill(pid, 0) == -1 && errno == ESRCH)
            }
        }
        #expect(events.contains(.delta("ready")))
        #expect(events.last == .finished(.stopped))
    }

    @Test func emptyTokenDoesNotLaunch() async throws {
        let client = try fixture(token: "")
        defer { cleanUp() }
        let events = await client.start(.init(cwd: work, prompt: "task")).reduce(into: []) { $0.append($1) }
        #expect(events == [.finished(.authenticationRequired)])
        #expect(!FileManager.default.fileExists(atPath: home.path))
    }

    @Test func rejectsProjectConfigBeforeLaunch() async throws {
        let client = try fixture()
        defer { cleanUp() }
        let project = work.appendingPathComponent(".codex")
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try Data().write(to: project.appendingPathComponent("config.toml"))
        let events = await client.start(.init(cwd: work, prompt: "task")).reduce(into: []) { $0.append($1) }
        #expect(events == [.finished(.unsupported)])
        #expect(!FileManager.default.fileExists(atPath: home.path))
    }

    @Test func approvalIsRetiredWhenPatchChanges() async throws {
        let client = try fixture()
        defer { cleanUp() }
        var events: [CodexEvent] = []
        for await event in await client.start(.init(cwd: work, prompt: "update")) {
            events.append(event)
            if case .resolved(let id) = event { #expect(await !client.answer(id: id, allow: true)) }
        }
        #expect(events.filter { if case .approval = $0 { true } else { false } }.count == 1)
        #expect(events.filter { if case .resolved = $0 { true } else { false } }.count == 1)
        #expect(events.last == .finished(.completed))
    }

    @Test func declinesPatchesThatLeaveThroughAnInnerLink() async throws {
        try await declinesWithoutApproval("escape")
    }

    @Test func declinesPatchesThroughDanglingInnerLinks() async throws {
        try await declinesWithoutApproval("dangling")
    }

    private func declinesWithoutApproval(_ prompt: String) async throws {
        let client = try fixture()
        defer { cleanUp() }
        var events: [CodexEvent] = []
        for await event in await client.start(.init(cwd: work, prompt: prompt)) { events.append(event) }
        #expect(!events.contains { if case .approval = $0 { true } else { false } })
        #expect(events.last == .finished(.completed))
    }
}

private let fake = #"""
#!/usr/bin/python3
import json, os, pathlib, signal, sys, time
root = pathlib.Path(__file__).parent.resolve()
scenario = (root/'scenario').read_text() if (root/'scenario').exists() else ''
if sys.argv[1:] == ['--version']:
    assert 'ACCESS_TOKEN' not in os.environ
    print('codex-cli ' + ('0.1.0' if scenario == 'wrong-version' else '0.179.0'))
    sys.exit(0)
signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGALRM, signal.SIGTERM])
signal.alarm(8)
assert sys.argv[1:4] == ['app-server', '--listen', 'stdio://']
args = ' '.join(sys.argv)
assert 'synthetic-marker' not in args and 'danger' not in args and 'bypass' not in args
assert 'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"' in args
assert 'shell_environment_policy.inherit="none"' in args
assert all(arg in args for arg in ['model_providers.openai_chatgpt_plan.request_max_retries=0',
    'model_providers.openai_chatgpt_plan.stream_max_retries=0', 'features.hooks=false',
    'features.plugins=false', 'features.shell_snapshot=false', 'mcp_servers={}'])
assert os.environ['ACCESS_TOKEN'] == 'synthetic-marker'
assert os.environ['CODEX_HOME'] == os.environ['HOME'] == str(root/'private')
assert not {'OPENAI_API_KEY', 'CODEX_API_KEY', 'REMY_TEST_MARKER', 'NODE_OPTIONS'}.intersection(os.environ)
assert pathlib.Path.cwd() == root/'private'
work = str(root/'work space')
schema = json.loads((root/'schema.json').read_text())
defs = schema['definitions']
methods = {v['properties']['method']['enum'][0]: v for kind in ('ClientRequest','ClientNotification')
           for v in defs[kind]['oneOf']}
def check(data, spec):
    assert set(spec.get('required', [])) <= data.keys() <= spec['properties'].keys()
def read():
    data = json.loads(input())
    if 'method' in data:
        spec = methods[data['method']]
        check(data, spec)
        if 'params' in data:
            node = schema
            for key in spec['properties']['params']['$ref'].split('/')[1:]:
                node = node[key]
            check(data['params'],node)
    return data
def send(**msg): print(json.dumps(msg), flush=True)
def reply(msg, **result): send(id=msg['id'], result=result)
def event(method, **kwargs): send(method=method, params=dict(ctx, **kwargs))
def finish(status='completed', **kwargs):
    send(method='turn/completed', params=dict(threadId=tid, turn=dict(id='turn', status=status, items=[], **kwargs)))
init = read()
assert init['method'] == 'initialize' and init['params']['clientInfo']['name'] == 'remy'
reply(init, userAgent='remy/1.0', platformFamily='unix', platformOs='macos', codexHome=str(root/'private'))
assert read()['method'] == 'initialized'
thread = read()
p = thread['params']
tid = p.get('threadId', 't1')
assert thread['method'] == ('thread/resume' if tid == 'old' else 'thread/start')
assert p['cwd'] == work and p['approvalPolicy'] == 'on-request' and p['approvalsReviewer'] == 'user'
assert p['modelProvider'] == 'openai_chatgpt_plan'
assert p['sandbox'] in ('read-only','workspace-write')
write = p['sandbox'] == 'workspace-write'
sandbox = dict(type='workspaceWrite' if write else 'readOnly', networkAccess=scenario == 'mismatch')
if write: sandbox.update(writableRoots=[work], excludeSlashTmp=True, excludeTmpdirEnvVar=True)
reply(thread, thread=dict(id=tid, turns=[{'text':'private-data'}]), cwd=work, model='test',
    modelProvider=p['modelProvider'], sandbox=sandbox, approvalPolicy='on-request', approvalsReviewer='user')
turn = read()
(root/'sent').touch()
assert turn['method'] == 'turn/start' and turn['params']['threadId'] == tid
prompt = turn['params']['input'][0]['text']
assert (prompt == 'stream') == write
if prompt == 'rpc':
    send(id=turn['id'], error=dict(code=-32000, message='private-data', data=dict(codexErrorInfo='unauthorized')))
    sys.exit(0)
ctx = dict(threadId=tid, turnId='turn')
reply(turn, turn=dict(id='turn', status='inProgress', items=[]))
if prompt == 'crash': sys.exit(1)
if prompt == 'malformed': print('{broken', flush=True); sys.exit(0)
if prompt == 'oversized': print('x' * 5000000, flush=True); sys.exit(0)
if prompt == 'leak': event('item/agentMessage/delta', itemId='a', delta='synthetic-marker')
if prompt == 'expired': event('error', error=dict(message='private-data',codexErrorInfo='unauthorized'),willRetry=True)
if prompt == 'retry': event('error', error=dict(message='private-data',codexErrorInfo='serverOverloaded'),willRetry=True)
if prompt == 'limit': finish('failed', error=dict(message='private-data',codexErrorInfo='usageLimitExceeded'))
if prompt in ('interrupted', 'failed'): finish(prompt)
if prompt == 'resume':
    event('item/agentMessage/delta', turnId='wrong', itemId='a', delta='private-data')
    event('item/agentMessage/delta', threadId='other', itemId='a', delta='private-data')
    event('item/completed',item=dict(type='agentMessage',id='final',text='final only'))
if prompt in ('stop','stubborn'):
    if prompt == 'stubborn': signal.signal(signal.SIGTERM, signal.SIG_IGN)
    event('item/agentMessage/delta', itemId='a',delta='ready')
    interrupt = read()
    assert interrupt['method'] == 'turn/interrupt' and interrupt['params'] == ctx
    (root/'interrupted').write_text(str(os.getpid()))
    reply(interrupt)
    if prompt == 'stubborn': time.sleep(7)
    finish('interrupted')
cmd = 'item/commandExecution/requestApproval'
file = 'item/fileChange/requestApproval'
def ask(method, key, **params):
    send(id=key, method=method, params=dict(ctx, itemId='i', startedAtMs=1, **params))
def expect(key, decision): assert read() == dict(id=key, result=dict(decision=decision))
if prompt == 'stale':
    ask(cmd, 'first', command='ls',cwd=work)
    send(method='serverRequest/resolved',params=dict(threadId=tid,requestId='first'))
    ask(cmd, 2, command='make', cwd=work, networkApprovalContext=dict(host='invalid', protocol='https'))
    expect(2,'decline')
    ask(file,3,grantRoot='/')
    expect(3,'decline')
    ask(cmd,4,command='make', cwd='/', kind='writeStdin')
    expect(4,'decline')
    ask(file,5)
    expect(5,'decline')
    ask('item/permissions/requestApproval',6)
    assert 'error' in read()
    ask(cmd,7,command='make',cwd=work,futureAccess=True)
    expect(7,'decline')
if prompt == 'escape':
    outside = root/'outside'/'inner'
    outside.mkdir(parents=True)
    os.symlink(outside, os.path.join(work, 'l'))
    for key, path in enumerate(['l/../escape.txt', os.path.join(work, 'l', '..', 'escape.txt')]):
        event('item/started',item=dict(type='fileChange',id='i',status='inProgress',changes=[dict(path=path,kind=dict(type='add'),diff='+x')]))
        ask(file,key)
        expect(key,'decline')
if prompt == 'dangling':
    os.symlink(root/'outside'/'missing', os.path.join(work, 'd'))
    for key, path in enumerate(['d', 'd/x.txt', os.path.join(work, 'd')]):
        event('item/started',item=dict(type='fileChange',id='i',status='inProgress',changes=[dict(path=path,kind=dict(type='add'),diff='+x')]))
        ask(file,key)
        expect(key,'decline')
if prompt == 'update':
    change = dict(path='a',kind=dict(type='add'),diff='+hello')
    event('item/started',item=dict(type='fileChange',id='i',status='inProgress',changes=[change]))
    ask(file,1)
    event('item/fileChange/patchUpdated',itemId='i',changes=[dict(change,path='../other')])
    expect(1,'decline')
    ask(file,2)
    expect(2,'decline')
if prompt == 'stream':
    print('private-data', file=sys.stderr)
    event('item/reasoning/textDelta', delta='private-data')
    line = json.dumps(dict(method='item/agentMessage/delta',params=dict(ctx,itemId='a',delta='hi 🐣')), ensure_ascii=False).encode()
    os.write(1,line[:-4]); time.sleep(.04); os.write(1,line[-4:]+b'\n')
    event('item/completed',item=dict(type='agentMessage',id='a',text='hi 🐣'))
    event('item/started', item=dict(type='commandExecution', id='i',command='make test', cwd=work, status='inProgress'))
    ask(cmd,11,command='make test',cwd=work,reason='Run tests')
    expect(11,'accept')
    event('item/commandExecution/outputDelta',itemId='i',delta='ok\n')
    event('item/started',item=dict(type='fileChange',id='i',status='inProgress',changes=[dict(path='hello.swift',kind=dict(type='add'),diff='+hello')]))
    ask(file,'12')
    expect('12','decline')
    event('turn/diff/updated', diff='--- a\n+++ b')
finish()
"""#
