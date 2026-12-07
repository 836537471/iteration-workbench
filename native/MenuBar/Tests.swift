import Foundation
import SQLite3

@main
struct NativeModelTests {
    static func check(_ condition: Bool, _ message: String) {
        if !condition { fatalError(message) }
    }
    static func main() throws {
        let workflow = try JSONDecoder().decode([WorkflowStep].self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
        check(workflow.count == 14 && workflow[3].key == "designFormat" && workflow[4].key == "branch" && workflow[11].key == "qa" && workflow[12].key == "releasePrep" && workflow[13].key == "prodVerify", "The installed workflow includes 14 steps with release prep and prod verify")
        check(workflow.allSatisfy { $0.tier != nil && $0.reference != nil && $0.verificationGate != nil }, "All 14 workflow steps expose L0/L1/L2 tier, reference, and verification gate")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("workbench-native-tests-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("workbench.sqlite").path
        let store = NativeStore(path: path)
        do { _ = try store.read(); fatalError("Missing database should fail") } catch NativeStoreError.unreadable {}
        check(!FileManager.default.fileExists(atPath: path), "A read must not create storage")
        var database: OpaquePointer?
        check(sqlite3_open(path, &database) == SQLITE_OK, "Fixture opens")
        defer { sqlite3_close(database) }
        sqlite3_exec(database, "CREATE TABLE requirements(data TEXT)", nil, nil, nil)
        var input: [String: Any] = ["id": "7140739011", "title": "Redis 优化", "version": "20261109", "category": "waiting", "threadId": "01a17bdf-e059-7de0-acdc-17a786623a09", "repos": ["/Users/test/workspace/erp-mall"], "branches": [["repo": "erp-mall", "name": "feature-redis"]], "links": [["label": "后端设计文档", "url": "https://example.com/doc"]], "steps": ["sync": ["status": "done", "evidence": "读取完成"], "curl": ["status": "done", "evidence": "接口依据"]]]
        input["localArtifacts"] = [["name": "核验记录", "path": "/tmp/evidence.md"], "/tmp/legacy-report.md"] as [Any]
        func append(_ input: [String: Any]) throws {
            let value = String(data: try JSONSerialization.data(withJSONObject: input), encoding: .utf8)!.replacingOccurrences(of: "'", with: "''")
            check(sqlite3_exec(database, "INSERT INTO requirements VALUES('\(value)')", nil, nil, nil) == SQLITE_OK, "Fixture inserts")
        }
        func replace(_ input: [String: Any]) throws {
            sqlite3_exec(database, "DELETE FROM requirements", nil, nil, nil)
            try append(input)
        }
        try replace(input)
        let before = try Data(contentsOf: URL(fileURLWithPath: path))
        let item = try store.read()[0]
        check(item.localArtifacts?.count == 2 && item.localArtifacts?[0].name == "核验记录" && item.localArtifacts?[1].name == "legacy-report.md" && item.localArtifacts?[1].path == "/tmp/legacy-report.md", "Mixed named artifacts and legacy path strings do not block the requirement list")
        let draft = try JSONDecoder().decode(DraftReceipt.self, from: Data("{\"status\":\"waiting\",\"title\":\"公司制单的标记传给OMS\"}".utf8))
        check(draft.status == "waiting" && draft.threadId == nil, "Unsent drafts do not pretend to have a formal client thread")
        check(item.doneCount(workflow) == 2, "Nonsequential steps count without filling gaps")
        check(!item.complete(workflow), "Incomplete workflow stays incomplete")
        check(item.matches("REDIS") && item.matches("714073") && item.matches("feature-redis"), "Search uses title, id and branches")
        check(item.codeSummary.contains("erp-mall  ·  feature-redis"), "Absolute repository paths match short branch repositories")
        check(before == (try Data(contentsOf: URL(fileURLWithPath: path))), "Native reading does not modify the database")
        var groupInput = input
        groupInput["id"] = "group-20261221-mall-decoupling"
        groupInput["version"] = "20261221"
        groupInput["members"] = [
            ["id": "7172418472", "title": "零库存C类快照", "url": "https://project.feishu.cn/xlb/story/detail/7172418472", "versions": ["20261209", "20261221"]] as [String: Any],
            ["id": "7172473475", "title": "门店商品仓配单位", "url": "https://project.feishu.cn/xlb/story/detail/7172473475", "versions": ["20261209", "20261221"]] as [String: Any]
        ]
        let group = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: groupInput))
        check(group.identityLabel == "合并任务 · 2 项需求" && group.matches("7172473475") && group.matches("仓配单位"), "Group cards expose their size and search across member names and IDs")
        check(group.fallbackPrompt.contains("detail/7172418472") && group.fallbackPrompt.contains("detail/7172473475") && group.fallbackPrompt.contains("单项完成不代表整组完成"), "Offline instructions preserve the entire group and QA boundary")
        var observedRepoInput = input
        observedRepoInput["repos"] = ["/Users/test/workspace/erp-mall", ["name": "som-dataproc", "path": "/Users/test/workspace/som-dataproc", "observedBranch": "hotfix-observed"], ["name": "erp-hub"]] as [Any]
        try replace(observedRepoInput)
        var bindingInput = input
        bindingInput["id"] = "7160383042"; bindingInput["title"] = "BI接口切换"; bindingInput.removeValue(forKey: "threadId")
        try append(bindingInput)
        let mixedBefore = try Data(contentsOf: URL(fileURLWithPath: path))
        let unlinkedItems = try store.read()
        check(unlinkedItems.count == 2, "A repository observation cannot prevent unrelated cards from refreshing")
        check(unlinkedItems[0].repos == ["/Users/test/workspace/erp-mall", "/Users/test/workspace/som-dataproc", "erp-hub"], "Repository strings, path observations and name-only observations decode together")
        check(unlinkedItems[0].codeSummary.contains("som-dataproc") && unlinkedItems[0].matches("erp-hub"), "Normalized repositories remain visible and searchable")
        check(unlinkedItems[1].threadId == nil, "The unbound card starts without a conversation")
        check(mixedBefore == (try Data(contentsOf: URL(fileURLWithPath: path))), "Repository normalization never rewrites source metadata")
        bindingInput["threadId"] = "01a1bdfb-c102-7bf2-b358-b56266393ec7"
        bindingInput["currentStep"] = "原会话已关联 · 交付进度待核对"
        sqlite3_exec(database, "DELETE FROM requirements WHERE rowid=2", nil, nil, nil)
        try append(bindingInput)
        let linkedItems = try store.read()
        check(linkedItems[1].threadId == "01a1bdfb-c102-7bf2-b358-b56266393ec7" && linkedItems[1].currentStep == "原会话已关联 · 交付进度待核对", "The next native read observes an external conversation binding alongside repository observations")
        check(try JSONEncoder().encode(unlinkedItems) != JSONEncoder().encode(linkedItems), "Conversation binding invalidates the native card signature")
        var futureInput = input; futureInput["version"] = "20261123"; futureInput["id"] = "7153591673"
        let future = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: futureInput))
        var removedInput = futureInput
        removedInput["iterationMembership"] = ["status": "out_of_scope", "version": "20261123", "reason": "已移出迭代"]
        let removed = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: removedInput))
        check(future.inIteration && !removed.inIteration && removed.doneCount(workflow) == future.doneCount(workflow), "Removal is independent of progress and keeps historic steps")
        removedInput["version"] = "20261209"
        let moved = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: removedInput))
        check(moved.inIteration, "An old membership record cannot exclude a different iteration")
        var selection = IterationSelection(); selection.reconcile([item, future])
        check(selection.version == "20261123" && selection.includes(future) && !selection.includes(item), "A newly discovered iteration is the default and scopes its cards")
        selection.version = "20261109"; selection.reconcile([item, future])
        check(selection.version == "20261109", "Polling preserves manual history selection")
        futureInput["version"] = "20261209"
        let next = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: futureInput))
        selection.reconcile([item, future, next]); check(selection.version == "20261209", "Discovering a new iteration switches once")
        selection.version = "all"; selection.reconcile([item, future, next])
        check(selection.includes(item) && selection.includes(future), "All iterations retain historical visibility")
        input["category"] = "completed"
        try replace(input)
        check(try store.read()[0].complete(workflow), "An explicit completed category remains protected even with incomplete historic step data")
        input["category"] = "waiting"
        input["steps"] = Dictionary(uniqueKeysWithValues: workflow.map { ($0.key, ["status": "done", "evidence": "已核对"]) })
        try replace(input)
        check(try store.read()[0].complete(workflow), "All confirmed steps override a stale stored category")
        var records = Dictionary(uniqueKeysWithValues: workflow.map { ($0.key, ["status": "done", "evidence": "原始完成依据"]) })
        records["designFormat"] = ["status": "waiting"]
        input["steps"] = records
        try replace(input)
        check(try !store.read()[0].complete(workflow), "A pending Qoder design stage prevents new delivery completion")
        records["designFormat"] = ["status": "exempt", "evidence": "升级前已进入开发，历史免补跑，不表示Qoder曾执行"]
        input["steps"] = records
        try replace(input)
        let upgraded = try store.read()[0]
        check(upgraded.complete(workflow) && upgraded.doneCount(workflow) == workflow.count && upgraded.exemptCount(workflow) == 1, "A documented historical exemption preserves completion without claiming execution")
        records["designFormat"] = ["status": "exempt", "evidence": ""]
        input["steps"] = records
        try replace(input)
        check(try !store.read()[0].complete(workflow), "An unsupported exemption never counts as verified progress")
        // Derived state, blocker classification, refresh summary, timestamps and preflight decoding.
        var staleFrontend = input
        staleFrontend["category"] = "waiting"
        staleFrontend["statusLabel"] = "准备整理文档"
        staleFrontend["currentStep"] = "准备整理文档"
        staleFrontend["nextAction"] = "准备整理文档"
        staleFrontend["attention"] = "等待确认文档"
        staleFrontend["steps"] = [
            "sync": ["status": "done", "evidence": "ok"],
            "confirm": ["status": "done", "evidence": "ok"],
            "documents": ["status": "done", "evidence": "ok"],
            "designFormat": ["status": "done", "evidence": "ok"],
            "branch": ["status": "done", "evidence": "ok"],
            "implement": ["status": "done", "evidence": "ok"],
            "review": ["status": "done", "evidence": "ok"],
            "deploy": ["status": "done", "evidence": "ok"],
            "curl": ["status": "done", "evidence": "ok"],
            "ready": ["status": "waiting", "note": "前端开发中，等待前端节点完成"],
        ]
        let frontendReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: staleFrontend))
        let frontendDerived = frontendReq.derivedState(workflow)
        check(frontendDerived.blockerKind == .frontend && frontendDerived.blockerLabel == "等前端", "Waiting ready step classifies as frontend blocker")
        check(!frontendDerived.nextAction.contains("准备整理文档") && !frontendDerived.staleFields.isEmpty, "Stale document text is replaced by derived next action")
        check(frontendReq.fallbackPrompt(workflow).contains("阻塞状态：等前端"), "Derived fallback prompt carries active blocker context")

        var tokenBlocked = staleFrontend
        tokenBlocked["steps"] = [
            "sync": ["status": "done", "evidence": "ok"],
            "confirm": ["status": "done", "evidence": "ok"],
            "documents": ["status": "done", "evidence": "ok"],
            "designFormat": ["status": "done", "evidence": "ok"],
            "branch": ["status": "done", "evidence": "ok"],
            "implement": ["status": "done", "evidence": "ok"],
            "review": ["status": "done", "evidence": "ok"],
            "deploy": ["status": "done", "evidence": "ok"],
            "curl": ["status": "waiting", "note": "测试 Token 401 尚未通过，需更新有效 Token"],
        ]
        tokenBlocked["nextAction"] = "测试 Token 401 尚未通过，需更新有效 Token"
        let tokenReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: tokenBlocked))
        check(tokenReq.derivedState(workflow).blockerKind == .token, "Token 401 note classifies as token blocker")

        var confirmBlocked = input
        confirmBlocked["category"] = "waiting"
        confirmBlocked["nextAction"] = "等待用户确认方案"
        confirmBlocked["steps"] = ["sync": ["status": "done", "evidence": "ok"], "confirm": ["status": "waiting", "note": "等待确认字段口径"]]
        let confirmReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: confirmBlocked))
        check(confirmReq.derivedState(workflow).blockerKind == .confirm, "Confirm waiting step classifies as confirm blocker")

        var qaBlocked = staleFrontend
        qaBlocked["steps"] = [
            "sync": ["status": "done", "evidence": "ok"],
            "confirm": ["status": "done", "evidence": "ok"],
            "documents": ["status": "done", "evidence": "ok"],
            "designFormat": ["status": "done", "evidence": "ok"],
            "branch": ["status": "done", "evidence": "ok"],
            "implement": ["status": "done", "evidence": "ok"],
            "review": ["status": "done", "evidence": "ok"],
            "deploy": ["status": "done", "evidence": "ok"],
            "curl": ["status": "done", "evidence": "ok"],
            "ready": ["status": "done", "evidence": "ok"],
            "cases": ["status": "done", "evidence": "ok"],
            "qa": ["status": "waiting", "note": "等待 QA 测试完成"],
        ]
        qaBlocked["nextAction"] = "等待 QA 测试完成"
        let qaReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: qaBlocked))
        check(qaReq.derivedState(workflow).blockerKind == .qa, "QA waiting step classifies as qa blocker")

        var readyAction = input
        readyAction["category"] = "testing"
        readyAction["nextAction"] = "继续开发实现"
        readyAction["steps"] = [
            "sync": ["status": "done", "evidence": "ok"],
            "confirm": ["status": "done", "evidence": "ok"],
            "documents": ["status": "done", "evidence": "ok"],
            "designFormat": ["status": "done", "evidence": "ok"],
            "branch": ["status": "done", "evidence": "ok"],
            "implement": ["status": "running", "note": "正在编码"],
        ]
        let readyReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: readyAction))
        check(readyReq.derivedState(workflow).actionable, "Active implement step is actionable today")

        sqlite3_exec(database, "CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)", nil, nil, nil)
        let refreshPayload = "{\"read\":9,\"added\":1,\"addedItems\":[{\"id\":\"1001\",\"title\":\"新需求A\",\"version\":\"20261209\"}],\"qaWarnings\":[{\"id\":\"1002\",\"title\":\"需求B\",\"reason\":\"详情未打开\"}],\"recordedAt\":\"2026-11-20T09:30:00.000Z\"}"
        check(sqlite3_exec(database, "INSERT INTO events(at,kind,data) VALUES('2026-11-20T09:30:05.000Z','requirements_refreshed','\(refreshPayload)')", nil, nil, nil) == SQLITE_OK, "Refresh event inserts")
        check(sqlite3_exec(database, "INSERT INTO events(at,kind,data) VALUES('2026-11-20T10:15:00.000Z','requirement_imported','{}')", nil, nil, nil) == SQLITE_OK, "Import event inserts")
        let latestRefresh = store.readLatestRefresh()
        check(latestRefresh.at == "2026-11-20T09:30:00.000Z" && latestRefresh.summary?.warningCount == 1 && (latestRefresh.summary?.briefLine.contains("新增 1 项：新需求A") ?? false), "NativeStore reads latest refresh summary and verified timestamp")
        check(store.readLatestLocalUpdate() == "2026-11-20T10:15:00.000Z", "NativeStore reads latest local update timestamp separately")

        let pfJSON = "{\"requirementId\":\"7140739011\",\"status\":\"error\",\"checkedAt\":\"2026-11-20T10:20:00.000Z\",\"focusStepKey\":\"implement\",\"focusStepNumber\":6,\"shouldPromptBeforeContinue\":true,\"summary\":\"1 个仓库存在阻断性问题\",\"repos\":[{\"repo\":\"erp-mall\",\"path\":\"/tmp/erp-mall\",\"pathSource\":\"workspace\",\"exists\":true,\"isGitRepo\":true,\"expectedBranch\":\"feature-a\",\"currentBranch\":\"feature-b\",\"detached\":false,\"head\":\"abc1234\",\"trackedDirty\":2,\"untracked\":1,\"dirtySample\":[\"M Foo.java\"],\"status\":\"error\",\"warnings\":[\"存在未提交改动\"],\"errors\":[\"分支不匹配\"]}]}"
        let pf = try JSONDecoder().decode(RepoPreflightResult.self, from: Data(pfJSON.utf8))
        check(pf.needsConfirmation && pf.repos.count == 1 && pf.repos[0].errors.count == 1, "Preflight error result requires confirmation before continue")

        // Multi-client attribution and settings reading
        var agyInput = input
        agyInput["threadClient"] = "antigravity"
        let agyReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: agyInput))
        check(agyReq.boundClient == .antigravity && agyReq.effectiveClient(default: .codex) == .antigravity, "Explicit Antigravity attribution overrides global default")
        let legacyCodexReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: input))
        check(legacyCodexReq.boundClient == .codex && legacyCodexReq.effectiveClient(default: .qoder) == .codex, "Legacy linked requirement defaults to Codex")
        var unlinkedClientInput = input; unlinkedClientInput.removeValue(forKey: "threadId")
        let unlinkedClientReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: unlinkedClientInput))
        check(unlinkedClientReq.boundClient == nil && unlinkedClientReq.effectiveClient(default: .qoder) == .qoder, "Unlinked requirement follows active client selection")
        sqlite3_exec(database, "CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)", nil, nil, nil)
        check(sqlite3_exec(database, "INSERT INTO settings VALUES('activeClient', '\"antigravity\"')", nil, nil, nil) == SQLITE_OK, "Settings inserts")
        check(store.readActiveClient() == .antigravity, "NativeStore reads persisted activeClient setting")

        // WorkingSummary counts in-scope, other-iteration, and unlinked active tasks across clients.
        var reqAInput = input; reqAInput["id"] = "7200000001"; reqAInput["title"] = "本期需求A"; reqAInput["version"] = "20261209"; reqAInput["threadId"] = "11111111-1111-1111-1111-111111111111"; reqAInput["threadClient"] = "antigravity"
        var reqBInput = input; reqBInput["id"] = "7200000002"; reqBInput["title"] = "往期需求B"; reqBInput["version"] = "20261123"; reqBInput["threadId"] = "22222222-2222-2222-2222-222222222222"; reqBInput["threadClient"] = "codex"
        let reqA = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: reqAInput))
        let reqB = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: reqBInput))
        let workingThreads = [
            ActivityThread(threadId: "11111111-1111-1111-1111-111111111111", client: "antigravity", requirementId: "7200000001", status: "running", label: "Antigravity 正在执行", title: "本期需求A", lastActivityAt: nil, startedAt: nil),
            ActivityThread(threadId: "22222222-2222-2222-2222-222222222222", client: "codex", requirementId: "7200000002", status: "running", label: "Codex 正在执行", title: "往期需求B", lastActivityAt: nil, startedAt: nil),
            ActivityThread(threadId: "33333333-3333-3333-3333-333333333333", client: "qoder", requirementId: nil, status: "running", label: "Qoder 正在执行", title: "临时 Qoder 任务", lastActivityAt: nil, startedAt: nil),
            ActivityThread(threadId: "44444444-4444-4444-4444-444444444444", client: "codex", requirementId: nil, status: "idle", label: "本轮已结束", title: "已结束会话", lastActivityAt: nil, startedAt: nil),
        ]
        let scopeSel = IterationSelection(version: "20261209")
        let workingSummary = WorkingSummary.compute(items: [reqA, reqB], activityThreads: workingThreads, activityStatus: "available", bridgeAvailable: true, iterationSelection: scopeSel)
        check(workingSummary.isConnected && workingSummary.totalWorkingCount == 3, "WorkingSummary sums all active tasks across scope, other iterations and unlinked sessions")
        check(workingSummary.inScopeWorkingCount == 1 && workingSummary.otherIterationWorkingCount == 1 && workingSummary.unlinkedWorkingCount == 1, "WorkingSummary separates in-scope, other-iteration and unlinked running counts")
        check(workingSummary.clientCounts.count == 3, "WorkingSummary tracks per-client running counts")
        let tooltip = workingSummary.menuBarTooltip(pendingCount: 5, actionableCount: 2)
        check(tooltip.contains("3 个任务正在工作") && tooltip.contains("本期需求A") && tooltip.contains("临时 Qoder 任务"), "Menu bar tooltip lists exact working count and task titles")
        let disconnectedSummary = WorkingSummary.compute(items: [reqA, reqB], activityThreads: workingThreads, activityStatus: "available", bridgeAvailable: false, iterationSelection: scopeSel)
        check(!disconnectedSummary.isConnected && disconnectedSummary.totalWorkingCount == 0, "Disconnected bridge does not report stale running tasks")

        // TestTokenStore persists with 0600 permissions, masks summary, and clears cleanly.
        let tokenStore = TestTokenStore(path: directory.appendingPathComponent("test-token.json").path)
        check(!tokenStore.readSummary().configured, "Missing test token reports unconfigured")
        let savedToken = try tokenStore.save("9343b77686064adfb63cb22c721c9dfd")
        check(savedToken.configured && savedToken.last4 == "9dfd" && savedToken.isToday, "Saved test token exposes masked last4 and today flag")
        let tokenAttrs = try FileManager.default.attributesOfItem(atPath: tokenStore.path)
        check((tokenAttrs[.posixPermissions] as? NSNumber)?.intValue == 0o600, "Test token file enforces 0600 permissions")
        let clearedToken = tokenStore.clear()
        check(!clearedToken.configured && !FileManager.default.fileExists(atPath: tokenStore.path), "Cleared test token removes local file")

        // Antigravity RequirementUsage with Powertools cost metadata decodes cleanly alongside legacy Codex TokenCost.
        let agyUsageJSON = "{\"threadId\":\"11111111-1111-1111-1111-111111111111\",\"client\":\"antigravity\",\"status\":\"ready\",\"usage\":{\"inputTokens\":41908335,\"cachedInputTokens\":40204242,\"cacheWriteInputTokens\":0,\"outputTokens\":196334,\"reasoningOutputTokens\":82000,\"totalTokens\":42104669},\"primaryTotalTokens\":40000000,\"descendantThreads\":1,\"requests\":224,\"cost\":{\"model\":\"Gemini 4 Neon / Gemini 4 Hydrogen\",\"estimatedUSD\":11.9367,\"inputUSD\":4.12,\"cachedInputUSD\":5.51,\"cacheWriteInputUSD\":0,\"outputUSD\":2.3067,\"actualUSD\":null,\"billedRequests\":0,\"gatewayRequests\":0,\"actualComplete\":false,\"inferredRequests\":0,\"pricedRequests\":224,\"unpricedRequests\":0,\"pricingSource\":\"powertools_snapshot\",\"pricingVerifiedAt\":\"2026-11-19\",\"models\":[\"Gemini 4 Neon\",\"Gemini 4 Hydrogen\"]}}"
        let agyUsage = try JSONDecoder().decode(RequirementUsage.self, from: Data(agyUsageJSON.utf8))
        check(agyUsage.client == "antigravity" && agyUsage.descendantThreads == 1 && (agyUsage.cost?.estimatedUSD ?? 0) > 11.9 && agyUsage.cost?.pricedRequests == 224, "Antigravity RequirementUsage with Powertools TokenCost decodes cleanly")
        let codexCostJSON = "{\"model\":\"gpt-6.1-sol\",\"estimatedUSD\":3.5,\"inputUSD\":1.0,\"cachedInputUSD\":0.5,\"cacheWriteInputUSD\":0,\"outputUSD\":2.0,\"actualUSD\":3.4,\"billedRequests\":10,\"gatewayRequests\":10,\"actualComplete\":true,\"inferredRequests\":0}"
        let codexCost = try JSONDecoder().decode(TokenCost.self, from: Data(codexCostJSON.utf8))
        check(codexCost.model == "gpt-6.1-sol" && codexCost.pricedRequests == nil && codexCost.models == nil, "Legacy Codex TokenCost remains decodable without Powertools metadata")

        // Batch 1 & Batch 2: ManualCompletion, ReleaseMeta, stagnation, prod-verify due, ReleaseSummaryPayload & CleanupScanResult
        var manualInput = input
        manualInput["category"] = "waiting"
        manualInput["steps"] = ["sync": ["status": "done", "evidence": "ok", "completedAt": "2026-11-10T00:00:00Z"]]
        manualInput["manualCompletion"] = ["completedAt": "2026-12-03T08:00:00Z", "reason": "飞书节点滞后，实际已结束", "note": "已确认结束"]
        let manualReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: manualInput))
        check(manualReq.complete(workflow) && manualReq.derivedState(workflow).stage.contains("人工一键完结"), "ManualCompletion marks requirement completed without fabricating steps")

        var releaseInput = input
        releaseInput["category"] = "testing"
        releaseInput["source"] = ["url": "https://project.feishu.cn/xlb/story/detail/7140739011", "recordedAt": "2026-11-25T00:00:00Z"]
        releaseInput["steps"] = ["sync": ["status": "done", "evidence": "ok", "completedAt": "2026-11-26T00:00:00Z"]]
        releaseInput["releaseMeta"] = [
            "sqlCheck": "done",
            "sqlNote": "DMS#1001",
            "configCheck": "na",
            "orderCheck": "done",
            "rollbackCheck": "done",
            "prodVersion": "v20261203.1",
            "prodReleasedAt": "2026-12-03 10:00",
            "needsProdVerify": true,
            "prodVerifyRemindAt": "2026-12-01T10:00:00Z",
            "prodVerifyNote": "检查订单表字段",
            "analysis": [
                "analyzedAt": "2026-12-03T09:00:00Z",
                "mergedToProd": false,
                "sqlNeeded": true,
                "configNeeded": true,
                "configRequiredCount": 1,
                "orderNeeded": true,
                "prodVerifyRecommended": true,
                "conflicts": ["同迭代跨需求 DDL 冲突：store_order_item_query_task"],
                "tables": ["store_order_item_query_task"],
                "indexes": ["uk_company_active_scope"],
                "envVars": ["BI_ADAPTER_URL(必填)"],
            ] as [String: Any],
            "updatedAt": "2026-11-28T00:00:00Z",
        ] as [String: Any]
        let releaseReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: releaseInput))
        let fixedNow = ISO8601DateFormatter().date(from: "2026-12-03T09:00:00Z")!
        check(releaseReq.stagnantDays(now: fixedNow) >= 5, "Stagnant days computed from latest timestamp")
        check(releaseReq.isProdVerifyDue(workflow, now: fixedNow), "Prod verify due flag triggers when reminder time passed")
        check(releaseReq.hasReleaseConflict && (releaseReq.releasePrepHeadline(workflow)?.contains("store_order_item_query_task") ?? false), "ReleaseAnalysis conflict surfaces on card headline")

        var multiIterInput = releaseInput
        multiIterInput["version"] = "20261228"
        multiIterInput["versions"] = ["20261225", "20261228"]
        let multiIterReq = try JSONDecoder().decode(Requirement.self, from: JSONSerialization.data(withJSONObject: multiIterInput))
        check(multiIterReq.allVersions == ["20261225", "20261228"] && multiIterReq.belongsToIteration("20261225") && multiIterReq.belongsToIteration("20261228") && multiIterReq.iterationDisplayLabel == "SOM-20261225 / SOM-20261228", "Multi-iteration requirement appears in every linked iteration while sharing one record")
        let sel1225 = IterationSelection(version: "20261225")
        let sel1228 = IterationSelection(version: "20261228")
        check(sel1225.includes(multiIterReq) && sel1228.includes(multiIterReq), "IterationSelection matches multi-iteration requirements in all linked iterations")

        let summaryJSON = "{\"version\":\"20261209\",\"totalRequirements\":3,\"completedCount\":1,\"qaDoneCount\":2,\"prepDoneCount\":1,\"prodVerifyPendingCount\":1,\"stagnantCount\":1,\"services\":[{\"service\":\"erp-mall-read\",\"count\":1,\"items\":[{\"id\":\"7140739011\",\"title\":\"测试\",\"version\":\"20261209\",\"branch\":\"feat/a\",\"complete\":false,\"qaDone\":true,\"prepDone\":true,\"verifyDone\":false,\"needsProdVerify\":true,\"prodVersion\":\"v1\",\"prodReleasedAt\":\"2026-12-03\"}]}],\"sqlItems\":[{\"id\":\"7140739011\",\"title\":\"测试\",\"status\":\"done\",\"note\":\"DMS#1\"}],\"configItems\":[],\"prodVerifyQueue\":[{\"id\":\"7140739011\",\"title\":\"测试\",\"version\":\"20261209\",\"remindAt\":\"2026-12-03 18:00\",\"prodVersion\":\"v1\",\"note\":\"DMS核数\",\"due\":true}],\"releaseDoc\":{\"version\":\"20261209\",\"title\":\"SOM-20261209-发版总览与上线清单\",\"token\":\"docxTest123\",\"url\":\"https://gaor4awyz1u.feishu.cn/docx/docxTest123\",\"folderToken\":\"fld123\",\"folderUrl\":\"https://gaor4awyz1u.feishu.cn/drive/folder/fld123\",\"revisionId\":2,\"updatedAt\":\"2026-12-07T02:45:00Z\",\"status\":\"updated\",\"error\":null},\"releaseMonitor\":{\"version\":\"20261209\",\"status\":\"active\",\"enabled\":true,\"chatId\":\"oc_test_mon_1\",\"chatName\":\"SOM-20261209 发布监控告警\",\"botId\":\"som-diagnosis-bot\",\"botName\":\"som 数据诊断助手\",\"botAppId\":\"cli_aa0786b09df81bb5\",\"services\":[\"erp-distribute-som\",\"erp-mall\"],\"rules\":[{\"ruleId\":\"iter-20261209-gray\",\"kind\":\"gray\",\"kindLabel\":\"灰度日志\",\"title\":\"SOM-20261209 灰度日志监控\",\"version\":1,\"enabled\":true,\"interval\":\"PT15M\",\"sources\":[\"prod-136\"],\"action\":\"created\"}],\"dataVerifyCount\":2,\"dataVerifyItems\":[{\"id\":\"7128487876\",\"title\":\"退货率报表\",\"note\":\"核对StarRocks视图\",\"tables\":[\"dwd_scm_delivery_in_di\"]}],\"monitorUrl\":\"https://som-radar--som.ali-test.xlbsoft.com/#/log-monitor\",\"updatedAt\":\"2026-12-07T12:00:00Z\",\"error\":null},\"costSummary\":{\"totalTokens\":1500000,\"estimatedUSD\":12.5,\"codexActualUSD\":3.2,\"byClient\":{\"codex\":{\"tasks\":1,\"tokens\":500000,\"estimatedUSD\":4.0,\"actualUSD\":3.2},\"antigravity\":{\"tasks\":2,\"tokens\":1000000,\"estimatedUSD\":8.5,\"actualUSD\":0}}},\"copyText\":\"# 发版总览\"}"
        let decodedSummary = try JSONDecoder().decode(ReleaseSummaryPayload.self, from: Data(summaryJSON.utf8))
        check(decodedSummary.services.count == 1 && decodedSummary.costSummary.totalTokens == 1500000 && decodedSummary.prodVerifyQueue.first?.due == true && decodedSummary.releaseDoc?.url == "https://gaor4awyz1u.feishu.cn/docx/docxTest123" && decodedSummary.releaseDoc?.revisionId == 2 && decodedSummary.releaseMonitor?.chatId == "oc_test_mon_1" && decodedSummary.releaseMonitor?.rules?.first?.ruleId == "iter-20261209-gray" && decodedSummary.releaseMonitor?.dataVerifyCount == 2, "ReleaseSummaryPayload decodes cleanly with releaseDoc and releaseMonitor")

        let cleanupJSON = "{\"requirementId\":\"7140739011\",\"checkedAt\":\"2026-12-03T09:00:00Z\",\"worktrees\":[{\"repo\":\"erp-mall\",\"repoDir\":\"/tmp/erp-mall\",\"path\":\"/tmp/wt-a\",\"branch\":\"feat/a\",\"dirtyCount\":0,\"merged\":true,\"mergedInto\":\"origin/prod\",\"safeToClean\":true,\"reason\":\"已合入\"}],\"branches\":[],\"skipped\":[],\"safeCount\":1}"
        let decodedCleanup = try JSONDecoder().decode(CleanupScanResult.self, from: Data(cleanupJSON.utf8))
        check(decodedCleanup.safeCount == 1 && decodedCleanup.worktrees.first?.safeToClean == true, "CleanupScanResult decodes cleanly")

        // Iteration 90h Schedule Record decoding & NativeStore settings read
        let scheduleJSON = "{\"version\":\"20261221\",\"startDate\":\"2026-12-03\",\"endDate\":\"2026-12-18\",\"excludedDates\":[\"2026-12-08\",\"2026-12-10\"],\"excludedDatesInput\":\"12-08, 12-10\",\"totalDays\":11.25,\"totalHours\":90,\"tailDays\":3,\"threadId\":\"11111111-1111-1111-1111-111111111111\",\"threadClient\":\"antigravity\",\"threadTitle\":\"SOM-20261221 自动排期\",\"draftMarker\":null,\"draftClient\":null,\"draftAt\":null,\"draftStatus\":\"bound\",\"executionStatus\":\"planned\",\"executionNote\":null,\"lastExecutedAt\":null,\"plan\":{\"version\":\"20261221\",\"owner\":\"蔡敏\",\"startDate\":\"2026-12-03\",\"endDate\":\"2026-12-18\",\"excludedDates\":[\"2026-12-08\",\"2026-12-10\"],\"workingDayCount\":10,\"hoursPerDay\":8,\"devWindow\":{\"startDate\":\"2026-12-03\",\"endDate\":\"2026-12-15\"},\"tailWindow\":{\"days\":3,\"integrationStart\":\"2026-12-16\",\"integrationEnd\":\"2026-12-17\",\"smokeStart\":\"2026-12-17\",\"smokeEnd\":\"2026-12-18\"},\"targetDays\":11.25,\"allocatedDays\":11.25,\"targetHours\":90,\"allocatedHours\":90,\"storyCount\":1,\"stories\":[{\"id\":\"7185355257\",\"title\":\"切仓模拟\",\"url\":\"https://project.feishu.cn/xlb/story/detail/7185355257\",\"priority\":\"P0\",\"groupId\":null,\"totalDays\":11.25,\"totalHours\":90,\"nodes\":[{\"key\":\"backendDesign\",\"name\":\"后端设计\",\"owner\":\"蔡敏\",\"multiOwner\":false,\"startDate\":\"2026-12-03\",\"endDate\":\"2026-12-05\",\"days\":2,\"hours\":16},{\"key\":\"backendDev\",\"name\":\"后端开发\",\"owner\":\"蔡敏\",\"multiOwner\":false,\"startDate\":\"2026-12-05\",\"endDate\":\"2026-12-15\",\"days\":6.45,\"hours\":51.6},{\"key\":\"integration\",\"name\":\"前后端接口联调\",\"owner\":\"蔡敏\",\"multiOwner\":true,\"startDate\":\"2026-12-16\",\"endDate\":\"2026-12-17\",\"days\":1.45,\"hours\":11.6},{\"key\":\"smokeTest\",\"name\":\"冒烟测试\",\"owner\":\"蔡敏\",\"multiOwner\":true,\"startDate\":\"2026-12-17\",\"endDate\":\"2026-12-18\",\"days\":1.35,\"hours\":10.8}]}],\"markdown\":\"# SOM-20261221\"},\"updatedAt\":\"2026-12-03T14:00:00Z\"}"
        let escapedSchedule = scheduleJSON.replacingOccurrences(of: "'", with: "''")
        check(sqlite3_exec(database, "INSERT INTO settings VALUES('iteration_schedule:20261221', '\(escapedSchedule)')", nil, nil, nil) == SQLITE_OK, "Schedule setting inserts")
        let loadedSchedules = store.readIterationSchedules()
        check(loadedSchedules["20261221"]?.plan?.effectiveAllocatedDays == 11.25 && loadedSchedules["20261221"]?.excludedDates?.count == 2 && loadedSchedules["20261221"]?.threadClient == "antigravity", "NativeStore reads persisted 人天 iteration schedule with excluded rest dates and dedicated thread binding")

        sqlite3_exec(database, "UPDATE requirements SET data='invalid'", nil, nil, nil)
        do { _ = try store.read(); fatalError("Corrupt data should fail") } catch NativeStoreError.invalidData {}
        if CommandLine.arguments.count > 2 {
            let client = BridgeClient(configurationPath: CommandLine.arguments[2])
            let health = try JSONSerialization.jsonObject(with: client.request("health")) as! [String: Any]
            check(health["transport"] as? String == "local-unix", "Swift communicates over the Unix bridge")
            _ = try JSONDecoder().decode(BridgeSnapshot.self, from: client.request("snapshot"))
        }
        if CommandLine.arguments.count > 3 {
            let liveItems = try NativeStore(path: CommandLine.arguments[3]).read()
            check(!liveItems.isEmpty, "The live database decodes without rewriting saved work")
            print("Read \(liveItems.count) live requirements")
        }
        print("Native model and optional IPC checks passed")
    }
}
