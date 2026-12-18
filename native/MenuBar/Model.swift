import Foundation
import SQLite3

enum ClientID: String, Codable, CaseIterable {
    case codex, antigravity, qoder

    var displayName: String {
        switch self {
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        case .qoder: return "Qoder"
        }
    }

    var shortLabel: String {
        switch self {
        case .codex: return "Codex"
        case .antigravity: return "AGY"
        case .qoder: return "Qoder"
        }
    }

    var appPath: String? {
        switch self {
        case .codex: return nil
        case .antigravity: return "/Applications/Antigravity.app"
        case .qoder: return "/Applications/Qoder.app"
        }
    }

    var bundleIdentifier: String? {
        switch self {
        case .codex: return nil
        case .antigravity: return "com.google.antigravity"
        case .qoder: return "com.qoder.app"
        }
    }

    var urlScheme: String {
        switch self {
        case .codex: return "codex"
        case .antigravity: return "antigravity"
        case .qoder: return "qoder-app"
        }
    }

    var supportsDirectContinue: Bool { self == .codex }
    var supportsDeepLinkThread: Bool { self == .codex }

    var segmentIndex: Int {
        switch self {
        case .codex: return 0
        case .antigravity: return 1
        case .qoder: return 2
        }
    }

    static func fromSegment(_ index: Int) -> ClientID {
        switch index {
        case 1: return .antigravity
        case 2: return .qoder
        default: return .codex
        }
    }
}

struct WorkflowStep: Codable {
    let key: String
    let name: String
    let description: String
    let reference: String?
    let tier: String?
    let tierLabel: String?
    let tierShortLabel: String?
    let verificationGate: String?
}
struct StepRecord: Codable {
    let status: String
    let evidence: String?
    let note: String?
    let completedAt: String?
    let updatedAt: String?
    let recordedAt: String?
}
struct ManualCompletion: Codable {
    let completedAt: String
    let reason: String?
    let note: String?
}
struct ReleaseAnalysis: Codable {
    let analyzedAt: String?
    let mergedToProd: Bool?
    let sqlNeeded: Bool?
    let configNeeded: Bool?
    let configRequiredCount: Int?
    let orderNeeded: Bool?
    let prodVerifyRecommended: Bool?
    let conflicts: [String]?
    let tables: [String]?
    let indexes: [String]?
    let envVars: [String]?
}
struct ReleaseMeta: Codable {
    let sqlCheck: String?
    let sqlNote: String?
    let configCheck: String?
    let configNote: String?
    let orderCheck: String?
    let orderNote: String?
    let rollbackCheck: String?
    let rollbackNote: String?
    let grayReleasedAt: String?
    let prodReleasedAt: String?
    let prodVersion: String?
    let releaseTicket: String?
    let needsProdVerify: Bool?
    let prodVerifyRemindAt: String?
    let prodVerifyNote: String?
    let analysis: ReleaseAnalysis?
    let updatedAt: String?
}
struct BranchRecord: Codable {
    let repo: String?
    let name: String?
    let base: String?
    let iteration: String?
    let worktree: String?
    let url: String?
    init(from decoder: Decoder) throws {
        if let raw = try? decoder.singleValueContainer().decode(String.self) {
            repo = nil; name = raw; base = nil; iteration = nil; worktree = nil; url = nil
        } else {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            repo = try values.decodeIfPresent(String.self, forKey: .repo)
            name = try values.decodeIfPresent(String.self, forKey: .name)
            base = try values.decodeIfPresent(String.self, forKey: .base)
            iteration = try values.decodeIfPresent(String.self, forKey: .iteration)
            worktree = try values.decodeIfPresent(String.self, forKey: .worktree)
            url = try values.decodeIfPresent(String.self, forKey: .url)
        }
    }
}
struct DocumentLink: Codable {
    let name: String
    let url: String
    private enum CodingKeys: String, CodingKey { case name, label, title, url }
    init(name: String, url: String) { self.name = name; self.url = url }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        url = try values.decode(String.self, forKey: .url)
        let candidate = [
            try values.decodeIfPresent(String.self, forKey: .name),
            try values.decodeIfPresent(String.self, forKey: .label),
            try values.decodeIfPresent(String.self, forKey: .title),
        ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
        name = candidate ?? url
    }
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(name, forKey: .name)
        try values.encode(url, forKey: .url)
    }
}
struct LocalArtifact: Codable {
    let name: String
    let path: String
    init(from decoder: Decoder) throws {
        if let path = try? decoder.singleValueContainer().decode(String.self) {
            self.path = path
            self.name = URL(fileURLWithPath: path).lastPathComponent
        } else {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            name = try values.decode(String.self, forKey: .name)
            path = try values.decode(String.self, forKey: .path)
        }
    }
}
struct RequirementSource: Codable { let url: String; let recordedAt: String? }
struct GroupedRequirement: Codable { let id: String; let title: String; let url: String; let versions: [String] }
struct IterationMembership: Codable { let status: String; let version: String; let checkedAt: String?; let reason: String? }
struct DetectedSurfaces: Codable, Equatable {
    let java: Bool
    let pc: Bool
    let rn: Bool
    let source: String?

    private enum CodingKeys: String, CodingKey { case java, pc, rn, app, source }

    init(java: Bool, pc: Bool, rn: Bool, source: String? = nil) {
        self.java = java; self.pc = pc; self.rn = rn; self.source = source
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        java = (try? fields.decodeIfPresent(Bool.self, forKey: .java)) ?? true
        pc = (try? fields.decodeIfPresent(Bool.self, forKey: .pc)) ?? false
        let appVal = try? fields.decodeIfPresent(Bool.self, forKey: .app)
        let rnVal = try? fields.decodeIfPresent(Bool.self, forKey: .rn)
        rn = appVal ?? rnVal ?? false
        source = try? fields.decodeIfPresent(String.self, forKey: .source)
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(java, forKey: .java)
        try fields.encode(pc, forKey: .pc)
        try fields.encode(rn, forKey: .rn)
        try fields.encode(rn, forKey: .app)
        try fields.encodeIfPresent(source, forKey: .source)
    }
}
struct DeliveryContextTask: Codable {
    let application: String?
    let ownerSide: String?
    let branchName: String?
}
struct DeliveryContext: Codable {
    let tasks: [DeliveryContextTask]?
}
struct PrdReviewSummary: Codable {
    let total: Int?
    let unreplied: Int?
    let pmReplied: Int?
    let resolved: Int?
}
struct PrdReply: Codable {
    let replyId: String?
    let userId: String?
    let userName: String?
    let createTime: String?
    let text: String?
}
struct PrdComment: Codable {
    let commentId: String
    let quote: String?
    let tag: String?
    let content: String?
    let isWhole: Bool?
    let isSolved: Bool?
    let replyCount: Int?
    let state: String?
    let latestReply: PrdReply?
}
struct PrdReviewState: Codable {
    let prdUrl: String?
    let pmName: String?
    let pmOpenId: String?
    let chatId: String?
    let chatName: String?
    let verdict: String?
    let verdictNote: String?
    let lastSyncedAt: String?
    let lastNotifiedAt: String?
    let summary: PrdReviewSummary?
    let comments: [PrdComment]?
}

struct FeishuDocItem: Codable {
    let url: String
    let category: String?
    let label: String
    let badge: String?
    let source: String?
}

struct LocalDocItem: Codable {
    let key: String
    let name: String
    let title: String?
    let group: String?
    let groupLabel: String?
    let repo: String?
    let ext: String?
    let kind: String?
    let size: Int?
    let mtimeMs: Double?
    let relPath: String?
    let path: String?
}

struct DagNodeSummary: Codable {
    let key: String
    let stage: Int
    let name: String
    let shortName: String?
    let status: String
    let skippable: Bool?
    let evidence: String?
    let gateHint: String?
}

struct DagSummaryInfo: Codable {
    let done: Int
    let total: Int
    let currentNodeKey: String?
    let currentNodeName: String?
    let currentNodeStage: Int?
    let currentNodeStatus: String?
    let currentNodeSkippable: Bool?
    let nodes: [DagNodeSummary]?
}

struct SessionHealthInfo: Codable {
    let sessionId: String?
    let assistantTurns: Int?
    let toolCalls: Int?
    let level: String?
    let advice: String?
}

// Delivery records may use repository names/paths or richer observations.
// Normalize only the native display value; the source record stays intact.
private struct RepositoryReference: Decodable {
    let value: String
    private enum CodingKeys: String, CodingKey { case name, path }
    init(from decoder: Decoder) throws {
        if let value = try? decoder.singleValueContainer().decode(String.self) {
            self.value = value
        } else {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            let path = try fields.decodeIfPresent(String.self, forKey: .path)
            let name = try fields.decodeIfPresent(String.self, forKey: .name)
            guard let value = [path, name].compactMap({ $0 }).first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
                throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Repository requires a path or name"))
            }
            self.value = value
        }
    }
}

struct Requirement: Codable {
    let id: String
    let title: String
    let members: [GroupedRequirement]?
    let version: String
    let versions: [String]?
    let category: String?
    let priority: String?
    let statusLabel: String?
    let currentStep: String?
    let nextAction: String?
    let attention: String?
    let threadId: String?
    let threadClient: String?
    let threadTitle: String?
    let closedAt: String?
    let repos: [String]?
    let branches: [BranchRecord]?
    let links: [DocumentLink]?
    let localArtifacts: [LocalArtifact]?
    let source: RequirementSource?
    let steps: [String: StepRecord]?
    let iterationMembership: IterationMembership?
    let manualCompletion: ManualCompletion?
    let releaseMeta: ReleaseMeta?
    let deliveryMode: String?
    let detectedSurfaces: DetectedSurfaces?
    let deliveryContext: DeliveryContext?
    let prdReview: PrdReviewState?
    let productManager: String?
    let qaOwner: String?
    let productDoc: String?
    let techDoc: String?
    let minutesUrl: String?
    let dagSummary: DagSummaryInfo?
    let sessionHealth: SessionHealthInfo?
    let feishuDocs: [FeishuDocItem]?
    let localDocs: [LocalDocItem]?

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        title = try fields.decode(String.self, forKey: .title)
        members = try fields.decodeIfPresent([GroupedRequirement].self, forKey: .members)
        version = try fields.decode(String.self, forKey: .version)
        versions = try fields.decodeIfPresent([String].self, forKey: .versions)
        category = try fields.decodeIfPresent(String.self, forKey: .category)
        priority = try fields.decodeIfPresent(String.self, forKey: .priority)
        statusLabel = try fields.decodeIfPresent(String.self, forKey: .statusLabel)
        currentStep = try fields.decodeIfPresent(String.self, forKey: .currentStep)
        nextAction = try fields.decodeIfPresent(String.self, forKey: .nextAction)
        attention = try fields.decodeIfPresent(String.self, forKey: .attention)
        threadId = try fields.decodeIfPresent(String.self, forKey: .threadId)
        threadClient = try fields.decodeIfPresent(String.self, forKey: .threadClient)
        threadTitle = try fields.decodeIfPresent(String.self, forKey: .threadTitle)
        closedAt = try fields.decodeIfPresent(String.self, forKey: .closedAt)
        repos = try fields.decodeIfPresent([RepositoryReference].self, forKey: .repos)?.map(\.value)
        branches = try fields.decodeIfPresent([BranchRecord].self, forKey: .branches)
        links = try fields.decodeIfPresent([DocumentLink].self, forKey: .links)
        localArtifacts = try fields.decodeIfPresent([LocalArtifact].self, forKey: .localArtifacts)
        source = try fields.decodeIfPresent(RequirementSource.self, forKey: .source)
        steps = try fields.decodeIfPresent([String: StepRecord].self, forKey: .steps)
        iterationMembership = try fields.decodeIfPresent(IterationMembership.self, forKey: .iterationMembership)
        manualCompletion = try fields.decodeIfPresent(ManualCompletion.self, forKey: .manualCompletion)
        releaseMeta = try fields.decodeIfPresent(ReleaseMeta.self, forKey: .releaseMeta)
        deliveryMode = try? fields.decodeIfPresent(String.self, forKey: .deliveryMode)
        detectedSurfaces = try? fields.decodeIfPresent(DetectedSurfaces.self, forKey: .detectedSurfaces)
        deliveryContext = try? fields.decodeIfPresent(DeliveryContext.self, forKey: .deliveryContext)
        prdReview = try? fields.decodeIfPresent(PrdReviewState.self, forKey: .prdReview)
        productManager = try? fields.decodeIfPresent(String.self, forKey: .productManager)
        qaOwner = try? fields.decodeIfPresent(String.self, forKey: .qaOwner)
        productDoc = try? fields.decodeIfPresent(String.self, forKey: .productDoc)
        techDoc = try? fields.decodeIfPresent(String.self, forKey: .techDoc)
        minutesUrl = try? fields.decodeIfPresent(String.self, forKey: .minutesUrl)
        dagSummary = try? fields.decodeIfPresent(DagSummaryInfo.self, forKey: .dagSummary)
        sessionHealth = try? fields.decodeIfPresent(SessionHealthInfo.self, forKey: .sessionHealth)
        feishuDocs = try? fields.decodeIfPresent([FeishuDocItem].self, forKey: .feishuDocs)
        localDocs = try? fields.decodeIfPresent([LocalDocItem].self, forKey: .localDocs)
    }

    var effectivePrdUrl: String? {
        if let u = prdReview?.prdUrl, !u.isEmpty { return u }
        if let u = productDoc, !u.isEmpty { return u }
        return nil
    }
    var effectivePmName: String? {
        if let p = prdReview?.pmName, !p.isEmpty { return p }
        if let p = productManager, !p.isEmpty { return p }
        return nil
    }

    var effectiveDeliveryMode: String {
        if deliveryMode == "backend" || deliveryMode == "frontend" || deliveryMode == "fullstack" {
            return deliveryMode!
        }
        return "fullstack"
    }
    var deliveryModeLabel: String {
        switch effectiveDeliveryMode {
        case "backend": return "纯后端协同"
        case "frontend": return "纯前端自研"
        default: return "全栈自闭环"
        }
    }
    var deliveryModeShortLabel: String {
        switch effectiveDeliveryMode {
        case "backend": return "纯后端"
        case "frontend": return "纯前端"
        default: return "全栈"
        }
    }
    var effectiveSurfaces: DetectedSurfaces {
        let mode = effectiveDeliveryMode
        if let ds = detectedSurfaces {
            let strict = ds.source == "manual" || ds.source == "prd_analysis"
            return DetectedSurfaces(
                java: strict ? ds.java : (mode != "frontend" && ds.java),
                pc: strict ? ds.pc : (mode != "backend" && ds.pc),
                rn: strict ? ds.rn : (mode != "backend" && ds.rn),
                source: ds.source ?? "meegle"
            )
        }
        if let tasks = deliveryContext?.tasks, !tasks.isEmpty {
            var java = false, pc = false, rn = false
            for t in tasks {
                let side = (t.ownerSide ?? "").uppercased()
                let app = (t.application ?? "").lowercased()
                if side == "BACKEND" { java = true }
                else if side == "PC" || matchesRegex(app, "web|admin|pc") { pc = true }
                else if side == "APP" || matchesRegex(app, "rn|app|mobile|mini") { rn = true }
                else { java = true }
            }
            return DetectedSurfaces(java: java, pc: pc, rn: rn, source: "efficiency_mcp")
        }
        let hasRnHint = matchesRegex(title, "\\bRN\\b|APP|移动端|掌柜|小程序|手持", caseInsensitive: true)
        let isTechOnly = matchesRegex(title, "【技术需求】|冷数据归档|对外接口|埋点")
        return DetectedSurfaces(
            java: mode != "frontend",
            pc: mode != "backend" && (!isTechOnly || mode == "frontend"),
            rn: mode != "backend" && hasRnHint,
            source: "inferred"
        )
    }
    var surfacesCompactLabel: String {
        let s = effectiveSurfaces
        let parts = [s.java ? "Java" : nil, s.pc ? "PC" : nil, s.rn ? "APP" : nil].compactMap { $0 }
        return parts.isEmpty ? "待选端" : parts.joined(separator: "+")
    }

    var allVersions: [String] {
        var set = Set<String>()
        for v in versions ?? [] where !v.isEmpty { set.insert(v) }
        if !version.isEmpty { set.insert(version) }
        return set.sorted()
    }
    func belongsToIteration(_ target: String) -> Bool {
        target == "all" || allVersions.contains(target)
    }
    var iterationDisplayLabel: String {
        let list = allVersions
        return list.isEmpty ? "SOM-\(version)" : list.map { "SOM-\($0)" }.joined(separator: " / ")
    }
    var inIteration: Bool { iterationMembership?.status != "out_of_scope" || iterationMembership?.version != version }
    var boundClient: ClientID? {
        if let raw = threadClient, let parsed = ClientID(rawValue: raw) { return parsed }
        return threadId != nil ? .codex : nil
    }
    func effectiveClient(default fallback: ClientID) -> ClientID { boundClient ?? fallback }

    private static let exemptableStepKeys: Set<String> = ["designFormat", "curl", "releasePrep", "prodVerify"]

    func exemptCount(_ workflow: [WorkflowStep]) -> Int {
        workflow.filter {
            Self.exemptableStepKeys.contains($0.key) &&
            steps?[$0.key]?.status == "exempt" &&
            !(steps?[$0.key]?.evidence?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }.count
    }
    func doneCount(_ workflow: [WorkflowStep]) -> Int { workflow.filter { steps?[$0.key]?.status == "done" }.count + exemptCount(workflow) }
    func complete(_ workflow: [WorkflowStep]) -> Bool {
        manualCompletion != nil || category == "completed" || (!workflow.isEmpty && doneCount(workflow) == workflow.count)
    }
    func stagnantDays(lastActivityAt: String? = nil, now: Date = Date()) -> Int {
        let isoFrac = ISO8601DateFormatter(); isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoPlain = ISO8601DateFormatter()
        func parseDate(_ raw: String?) -> Date? {
            guard let raw, !raw.isEmpty else { return nil }
            return isoFrac.date(from: raw) ?? isoPlain.date(from: raw)
        }
        var dates: [Date] = []
        if let d = parseDate(lastActivityAt) { dates.append(d) }
        if let d = parseDate(releaseMeta?.updatedAt) { dates.append(d) }
        if let d = parseDate(releaseMeta?.prodReleasedAt) { dates.append(d) }
        if let d = parseDate(source?.recordedAt) { dates.append(d) }
        for record in (steps ?? [:]).values {
            if let d = parseDate(record.completedAt) { dates.append(d) }
            if let d = parseDate(record.updatedAt) { dates.append(d) }
            if let d = parseDate(record.recordedAt) { dates.append(d) }
        }
        guard let latest = dates.max() else { return 0 }
        let seconds = max(0, now.timeIntervalSince(latest))
        return Int(seconds / 86400)
    }
    func isProdVerifyDue(_ workflow: [WorkflowStep], now: Date = Date()) -> Bool {
        guard inIteration, !complete(workflow), releaseMeta?.needsProdVerify == true else { return false }
        let pvStatus = steps?["prodVerify"]?.status
        if pvStatus == "done" || (pvStatus == "exempt" && !(steps?["prodVerify"]?.evidence?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)) {
            return false
        }
        guard let raw = releaseMeta?.prodVerifyRemindAt, !raw.isEmpty else { return false }
        let isoFrac = ISO8601DateFormatter(); isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoPlain = ISO8601DateFormatter()
        let simple = DateFormatter(); simple.dateFormat = "yyyy-MM-dd HH:mm"
        guard let target = isoFrac.date(from: raw) ?? isoPlain.date(from: raw) ?? simple.date(from: raw) else { return false }
        return target <= now
    }
    var hasReleaseConflict: Bool {
        !(releaseMeta?.analysis?.conflicts?.isEmpty ?? true)
    }
    func needsDmsBadge(_ workflow: [WorkflowStep]) -> Bool {
        guard inIteration, !complete(workflow) else { return false }
        return releaseMeta?.sqlCheck == "pending" && releaseMeta?.analysis?.sqlNeeded == true
    }
    func needsConfigBadge(_ workflow: [WorkflowStep]) -> Bool {
        guard inIteration, !complete(workflow) else { return false }
        return releaseMeta?.configCheck == "pending" && ((releaseMeta?.analysis?.configRequiredCount ?? 0) > 0 || releaseMeta?.analysis?.configNeeded == true)
    }
    func releasePrepHeadline(_ workflow: [WorkflowStep]) -> String? {
        guard inIteration, !complete(workflow), let meta = releaseMeta else { return nil }
        var parts: [String] = []
        if hasReleaseConflict, let c = meta.analysis?.conflicts?.first {
            parts.append("⚠ \(c)")
        }
        if meta.sqlCheck == "pending", meta.analysis?.sqlNeeded == true, let note = meta.sqlNote, !note.isEmpty {
            parts.append("DMS: \(note)")
        }
        if meta.configCheck == "pending", meta.analysis?.configNeeded == true, let note = meta.configNote, !note.isEmpty {
            parts.append("配置: \(note)")
        } else if meta.configCheck == "done", let vars = meta.analysis?.envVars, !vars.isEmpty {
            parts.append("可选环境变量: \(vars.prefix(3).joined(separator: ", "))")
        }
        if meta.analysis?.mergedToProd == true {
            parts.append("分支已合入 prod，可核实后一键完成")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " | ")
    }
    func matches(_ query: String) -> Bool {
        if query.isEmpty { return true }
        var fields: [String] = [title, id]
        for member in members ?? [] {
            fields.append(member.id)
            fields.append(member.title)
        }
        fields.append(contentsOf: repos ?? [])
        fields.append(contentsOf: (branches ?? []).compactMap(\.name))
        return fields.joined(separator: " ").localizedCaseInsensitiveContains(query)
    }
    var identityLabel: String { (members?.isEmpty == false) ? "合并任务 · \(members!.count) 项需求" : "#\(id)" }
    var groupContext: String {
        guard let members, !members.isEmpty else { return "" }
        return "这是工作台本地合并任务 \(id)，按 SOM-\(version) 统一维护进度。逐项读取以下全部需求，单项完成不代表整组完成；QA测试收尾须核实当前迭代全部成员。其他迭代独立跟踪。\n" + members.enumerated().map { "\($0.offset+1). \($0.element.title)（#\($0.element.id)）：\($0.element.url)" }.joined(separator: "\n") + "\n"
    }
    var hasCodeLocations: Bool { !(repos ?? []).isEmpty || !(branches ?? []).isEmpty }
    var fallbackPrompt: String {
        "[迭代工作台 · 继续] 需求「\(title)」（\(id)，SOM-\(version)）\n" + groupContext + deliveryFallbackPrompt
    }
    func fallbackPrompt(_ workflow: [WorkflowStep]) -> String {
        let state = derivedState(workflow)
        let blocker = state.isBlocked ? "；阻塞状态：\(state.blockerLabel ?? state.blockerKind.label)" : ""
        let stepMeta = state.focusStepKey.flatMap { key in workflow.first { $0.key == key } }
        let pointer = stepMeta?.reference.map { "仅加载当前步骤 `iteration-delivery/\($0)`" } ?? "按需加载 `iteration-delivery` 对应步骤 reference"
        let tierLine = stepMeta?.tierShortLabel.map { "- 执行层级：\($0)（\(stepMeta?.tierLabel ?? "")）\(stepMeta?.verificationGate.map { "；验收门禁：\($0)" } ?? "")。\n" } ?? ""
        let modeLine = "- 交付形态：\(deliveryModeLabel)｜本人负责端：\(surfacesCompactLabel)。\n"
        let context = modeLine + "- 当前状态：\(state.stage)；下一步：\(state.nextAction)\(blocker)。\n- 唯一规则源：使用 `iteration-delivery`，\(pointer)。\n\(tierLine)"
        return "[迭代工作台 · 继续] 需求「\(title)」（\(id)，SOM-\(version)）\n" + groupContext + context + deliveryFallbackPrompt
    }

    private var deliveryFallbackPrompt: String {
        "- 工具与护栏：先运行 `node scripts/wb.mjs status \(id)` 核对最新进度与分支，完成后用 `wb.mjs step` 写回带依据的完成记录；此次点击“继续”仅恢复执行或讨论，不代表用户确认任何未确认细节；正式上线等待用户发起。"
    }
    var codeSummary: String {
        (repos ?? []).map { repo in
            let name = URL(fileURLWithPath: repo).lastPathComponent
            let branch = branches?.first { value in value.repo == repo || value.repo.map { URL(fileURLWithPath: $0).lastPathComponent } == name }
            return "\(name)  ·  \(branch?.name ?? "需求分支待核对")"
        }.joined(separator: "\n")
    }
}


enum BlockerKind: String, Codable, CaseIterable {
    case confirm, frontend, token, qa, other, ready, none

    static var blockerGroups: [BlockerKind] { [.confirm, .frontend, .token, .qa, .other] }

    var label: String {
        switch self {
        case .confirm: return "等你确认"
        case .frontend: return "等前端"
        case .token: return "等测试 Token"
        case .qa: return "等 QA"
        case .other: return "其他阻塞"
        case .ready: return "可直接推进"
        case .none: return ""
        }
    }
}

struct DerivedRequirementState: Equatable {
    let focusStepKey: String?
    let focusStepNumber: Int?
    let focusStepName: String?
    let focusStatus: String
    let stage: String
    let nextAction: String
    let attention: String
    let statusLabel: String
    let staleFields: [String]
    let blockerKind: BlockerKind
    let blockerLabel: String?
    let blockerReason: String?

    var actionable: Bool { blockerKind == .ready }
    var isBlocked: Bool { BlockerKind.blockerGroups.contains(blockerKind) }
}

private let defaultNextActions: [String: String] = [
    "sync": "先关联或创建需求原会话，核对需求范围、迭代归属与涉及端（Java/PC/RN）。",
    "confirm": "图文结合+白话举例逐项澄清前后端业务与实现问题，确认后生成飞书设计文档。",
    "documents": "按步骤讲解全栈设计与共享 API 契约文档并逐项确认，全部确认后精简定稿。",
    "designFormat": "将已确认定稿交给 Qoder 使用 xlb-design-doc 整理原飞书设计文档。",
    "branch": "通过轻舟 MCP 一次性准备 BACKEND + PC/APP 分支与工作目录并绑定本轮迭代。",
    "implement": "按共享 API 契约完成 Java 后端与 PC/RN 前端实现、本地单测/构建及测试 SQL。",
    "review": "先运行 wb review 生成 OCR 审查包（含 JPA 脏检查）并核对前端契约对齐，交 Qoder（GLM-5.4）审查一次。",
    "deploy": "轻舟 MCP 先发后端 test → 切泳道 → 发前端 test/本地代理联调并核对健康状态。",
    "curl": "使用工作台今日测试 Token 完成 curl 接口验证并留档（纯前端可免检）。",
    "ready": "核对前后端泳道联调打通与坚果「研发冒烟」本人已发布用例清单（纯后端则核对飞书前端节点）。",
    "cases": "登录测试网页/端上入口执行已分配给蔡敏的研发冒烟用例，免弹窗贴图回填并刷新核实。",
    "qa": "核对本需求当前迭代的飞书“QA测试”节点；明确已完成后进入上线前准备。",
    "releasePrep": "核对上线前 SQL/DMS、轻舟配置确认、前后端发布顺序与回滚预案（无前置变更可一键免检）。",
    "prodVerify": "正式上线后执行 DMS 只读核数与 Grafana 巡检，或确认无需线上核验（免检）。",
]

private let staleStepPatterns: [(String, String)] = [
    ("confirm", "(等待|准备|先).*澄清|待澄清|澄清需求与方案|创建或关联.*会话"),
    ("documents", "(等待|准备|继续).*文档讲解|确认文档讲解|等待确认文档|逐步讲解确认|第\\s*3\\s*步.*定稿|(准备|待|先)整理文档|整理飞书文档|精简.*文档"),
    ("designFormat", "启动\\s*Qoder|Qoder\\s*(规范化|整理|桌面)|规范化设计文档|等待原文档生成及写入|(准备|待|先)整理.*文档|xlb-design-doc"),
    ("branch", "准备.*分支|新建需求分支"),
    ("implement", "待实现|准备开发|开始编码"),
    ("review", "等待\\s*Qoder\\s*审查|提交\\s*Qoder\\s*代码审查"),
    ("deploy", "待部署测试|准备合并迭代分支"),
    ("curl", "等待\\s*curl\\s*验证|待完成\\s*curl"),
]

private func matchesRegex(_ text: String, _ pattern: String, caseInsensitive: Bool = false) -> Bool {
    let options: String.CompareOptions = caseInsensitive ? [.regularExpression, .caseInsensitive] : [.regularExpression]
    return text.range(of: pattern, options: options) != nil
}

extension Requirement {
    func isStepResolved(_ key: String) -> Bool {
        guard let record = steps?[key] else { return false }
        if record.status == "done" { return true }
        let exemptable: Set<String> = ["designFormat", "curl", "releasePrep", "prodVerify"]
        return exemptable.contains(key) && record.status == "exempt" && !(record.evidence?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    func derivedState(_ workflow: [WorkflowStep]) -> DerivedRequirementState {
        let trim: (String?) -> String = { ($0 ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
        if !inIteration {
            let reason = trim(iterationMembership?.reason).isEmpty ? "已移出当前迭代 · 历史记录保留" : trim(iterationMembership?.reason)
            let att = trim(attention).isEmpty ? reason : trim(attention)
            return DerivedRequirementState(
                focusStepKey: nil, focusStepNumber: nil, focusStepName: nil, focusStatus: "out_of_scope",
                stage: reason, nextAction: reason, attention: att, statusLabel: "已移出",
                staleFields: [], blockerKind: .none, blockerLabel: nil, blockerReason: nil
            )
        }
        if complete(workflow) {
            if let mc = manualCompletion {
                let reason = trim(mc.reason).isEmpty ? "人工一键完结" : trim(mc.reason)
                let note = trim(mc.note).isEmpty ? "已由本人一键完结（\(reason)），可随时撤销恢复。" : trim(mc.note)
                return DerivedRequirementState(
                    focusStepKey: workflow.last?.key, focusStepNumber: workflow.count, focusStepName: workflow.last?.name, focusStatus: "done",
                    stage: "人工一键完结（\(reason)）", nextAction: note, attention: note, statusLabel: "已完成",
                    staleFields: [], blockerKind: .none, blockerLabel: nil, blockerReason: nil
                )
            }
            let next = trim(nextAction).isEmpty ? "全部交付与上线核验已完成。" : trim(nextAction)
            let stage = trim(currentStep).isEmpty ? "第\(workflow.count)步 · \(workflow.last?.name ?? "已完成")" : trim(currentStep)
            let att = trim(attention).isEmpty ? next : trim(attention)
            return DerivedRequirementState(
                focusStepKey: workflow.last?.key, focusStepNumber: workflow.count, focusStepName: workflow.last?.name, focusStatus: "done",
                stage: stage, nextAction: next, attention: att, statusLabel: "已完成",
                staleFields: [], blockerKind: .none, blockerLabel: nil, blockerReason: nil
            )
        }

        let runningIndex = workflow.firstIndex { steps?[$0.key]?.status == "running" }
        let waitingIndex = workflow.firstIndex { steps?[$0.key]?.status == "waiting" }
        let firstPendingIndex = workflow.firstIndex { !isStepResolved($0.key) }
        let focusIndex = runningIndex ?? waitingIndex ?? firstPendingIndex ?? max(0, workflow.count - 1)
        let focusStep = workflow.isEmpty ? nil : workflow[focusIndex]
        let focusKey = focusStep?.key
        let focusNum = focusIndex + 1
        let focusName = focusStep?.name ?? "待核对"
        let focusStatus = focusKey.flatMap { steps?[$0]?.status } ?? "unknown"

        var prefixDone = 0
        for step in workflow {
            if isStepResolved(step.key) { prefixDone += 1 } else { break }
        }

        let stepKeySet = Set(workflow.map(\.key))
        func textMentionsResolvedStep(_ value: String) -> Bool {
            guard !value.isEmpty else { return false }
            for (stepKey, pattern) in staleStepPatterns {
                guard let ruleIndex = workflow.firstIndex(where: { $0.key == stepKey }), ruleIndex < focusIndex else { continue }
                guard isStepResolved(stepKey) else { continue }
                if matchesRegex(value, pattern) && !matchesRegex(value, "复用.*Qoder|唯一一次\\s*Qoder") {
                    return true
                }
            }
            if let regex = try? NSRegularExpression(pattern: "第\\s*(\\d{1,2})\\s*步"),
               let match = regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)),
               let numRange = Range(match.range(at: 1), in: value),
               let mentioned = Int(value[numRange]),
               mentioned >= 1 && mentioned <= workflow.count {
                let mentionedStep = workflow[mentioned - 1]
                let resolved = isStepResolved(mentionedStep.key)
                let contextOfCompletion = matchesRegex(value, "第\\s*\(mentioned)\\s*步\\s*(?:已)?(?:完成|通过|结束)")
                if resolved && mentioned <= focusIndex && !contextOfCompletion && !matchesRegex(value, "复用|保留") {
                    return true
                }
            }
            return false
        }

        let rawCurrent = trim(currentStep)
        let rawNext = trim(nextAction)
        let rawAttention = trim(attention)
        let rawStatus = trim(statusLabel)
        let stepNote = trim(focusKey.flatMap { steps?[$0]?.note })

        let currentStale = rawCurrent.isEmpty || stepKeySet.contains(rawCurrent) || textMentionsResolvedStep(rawCurrent)
        let nextStale = rawNext.isEmpty || textMentionsResolvedStep(rawNext)
        let attentionStale = rawAttention.isEmpty || textMentionsResolvedStep(rawAttention)
        let statusStale = rawStatus.isEmpty || textMentionsResolvedStep(rawStatus)

        var staleFields: [String] = []
        if !rawCurrent.isEmpty && currentStale { staleFields.append("currentStep") }
        if !rawNext.isEmpty && nextStale { staleFields.append("nextAction") }
        if !rawAttention.isEmpty && attentionStale { staleFields.append("attention") }
        if !rawStatus.isEmpty && statusStale { staleFields.append("statusLabel") }

        let computedStage: String
        if threadId == nil {
            computedStage = "等待关联原会话"
        } else if focusStatus == "waiting" {
            computedStage = prefixDone > 0 ? "第\(prefixDone)步已完成 · 等待第\(focusNum)步 \(focusName)" : "第\(focusNum)步 \(focusName) · 等待就绪"
        } else if focusStatus == "running" {
            computedStage = "第\(focusNum)步 \(focusName) · 进行中"
        } else {
            computedStage = "待进入第\(focusNum)步 · \(focusName)"
        }

        let stage = currentStale ? computedStage : rawCurrent
        let effectiveAttention = attentionStale ? stepNote : rawAttention
        let fallbackNext = !stepNote.isEmpty ? stepNote : (!effectiveAttention.isEmpty ? effectiveAttention : (focusKey.flatMap { defaultNextActions[$0] } ?? "推进第\(focusNum)步：\(focusName)"))
        let effectiveNext = nextStale ? fallbackNext : rawNext
        let activeNote = !effectiveAttention.isEmpty ? effectiveAttention : stepNote
        let combined = [stage, activeNote, effectiveNext, rawStatus].filter { !$0.isEmpty }.joined(separator: " ")
        let isWaiting = focusStatus == "waiting" || category == "waiting"

        let blockerKind: BlockerKind
        let blockerLabel: String?
        let blockerReason: String?

        let mode = effectiveDeliveryMode
        let explicitFrontendWait = matchesRegex(combined, "等前端|等待前端|前端节点未完成|前端.*进行中")
        if threadId == nil {
            blockerKind = .ready; blockerLabel = "待创建会话"; blockerReason = nil
        } else if focusKey == "ready" && (
            (mode == "backend" && (isWaiting || matchesRegex(combined, "前端|APP开发|前端节点"))) ||
            (mode != "backend" && isWaiting && explicitFrontendWait)
        ) {
            blockerKind = .frontend; blockerLabel = "等前端"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else if focusKey == "qa" && (isWaiting || matchesRegex(combined, "QA|测试收尾")) {
            blockerKind = .qa; blockerLabel = "等 QA"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else if matchesRegex(combined, "(测试\\s*Token|Token\\s*401|旧\\s*Token|有效\\s*Token|Token\\s*(缺失|失效)|401\\s*尚未通过)", caseInsensitive: true) {
            blockerKind = .token; blockerLabel = "等测试 Token"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else if focusKey == "confirm" || focusKey == "documents" {
            if matchesRegex(combined, "(BI|StarRocks|SR\\s*实例|快照表|未知表|Unknown table|5502|外部|协调|第三方)", caseInsensitive: true) {
                blockerKind = .other; blockerLabel = "其他阻塞"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
            } else if isWaiting || matchesRegex(combined, "等待.*(确认|讲解)|待确认|待澄清|逐项确认") {
                blockerKind = .confirm; blockerLabel = "等你确认"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
            } else if matchesRegex(combined, "测试发布|业务验收|QA|验收") {
                blockerKind = .qa; blockerLabel = "等 QA"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
            } else {
                blockerKind = .confirm; blockerLabel = "等你确认"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
            }
        } else if matchesRegex(combined, "等待.*(用户|本人|你)确认|待确认") {
            blockerKind = .confirm; blockerLabel = "等你确认"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else if explicitFrontendWait && (mode == "backend" || isWaiting) {
            blockerKind = .frontend; blockerLabel = "等前端"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else if matchesRegex(combined, "等待\\s*QA|等\\s*QA|QA测试未开始") {
            blockerKind = .qa; blockerLabel = "等 QA"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else if isWaiting {
            blockerKind = .other; blockerLabel = "其他阻塞"; blockerReason = activeNote.isEmpty ? effectiveNext : activeNote
        } else {
            blockerKind = .ready; blockerLabel = "可直接推进"; blockerReason = nil
        }

        let computedStatus: String
        if BlockerKind.blockerGroups.contains(blockerKind), let blockerLabel {
            computedStatus = blockerLabel
        } else if threadId == nil {
            computedStatus = "待创建会话"
        } else if focusStatus == "running" {
            computedStatus = "第\(focusNum)步进行中"
        } else {
            computedStatus = "待推进"
        }
        let finalStatus = statusStale ? computedStatus : rawStatus

        return DerivedRequirementState(
            focusStepKey: focusKey,
            focusStepNumber: focusNum,
            focusStepName: focusName,
            focusStatus: focusStatus,
            stage: stage,
            nextAction: effectiveNext,
            attention: effectiveAttention.isEmpty ? effectiveNext : effectiveAttention,
            statusLabel: finalStatus,
            staleFields: staleFields,
            blockerKind: blockerKind,
            blockerLabel: blockerLabel,
            blockerReason: blockerReason
        )
    }
}

struct IterationSelection {
    var version: String?
    private var known = Set<String>()
    init(version: String? = nil) { self.version = version }
    mutating func reconcile(_ items: [Requirement]) {
        let available = Set(items.flatMap(\.allVersions))
        let latest = available.sorted().last
        if version != "all" {
            if version == nil || !available.contains(version!) { version = latest }
            else if let latest, let previous = known.sorted().last, latest > previous { version = latest }
        }
        known = available
    }
    func includes(_ item: Requirement) -> Bool { version == "all" || item.belongsToIteration(version ?? "") }
}

struct ActivityThread: Codable {
    let threadId: String
    let client: String?
    let requirementId: String?
    let status: String
    let label: String?
    let title: String?
    let lastActivityAt: String?
    let startedAt: String?
}
struct ActivitySnapshot: Codable {
    let status: String
    let activeClient: String?
    let runningCount: Int?
    let threads: [ActivityThread]
}

struct WorkingSummary {
    let bridgeAvailable: Bool
    let activityAvailable: Bool
    let runningRequirementsInScope: [Requirement]
    let runningRequirementsOtherIterations: [Requirement]
    let runningUnlinkedThreads: [ActivityThread]
    let clientCounts: [(ClientID, Int)]

    var runningRequirementsAll: [Requirement] {
        runningRequirementsInScope + runningRequirementsOtherIterations
    }
    var totalWorkingCount: Int {
        runningRequirementsAll.count + runningUnlinkedThreads.count
    }
    var inScopeWorkingCount: Int { runningRequirementsInScope.count }
    var otherIterationWorkingCount: Int { runningRequirementsOtherIterations.count }
    var unlinkedWorkingCount: Int { runningUnlinkedThreads.count }
    var isConnected: Bool { bridgeAvailable && activityAvailable }

    var breakdownText: String {
        if !isConnected { return "执行桥未连接，暂无法实时读取工作状态" }
        if totalWorkingCount == 0 { return "当前没有正在执行的任务或会话" }
        var parts: [String] = []
        if inScopeWorkingCount > 0 { parts.append("当前迭代 \(inScopeWorkingCount) 项需求") }
        if otherIterationWorkingCount > 0 { parts.append("其他迭代 \(otherIterationWorkingCount) 项需求") }
        if unlinkedWorkingCount > 0 { parts.append("未关联需求 \(unlinkedWorkingCount) 个会话") }
        return parts.joined(separator: " · ")
    }

    func menuBarTooltip(pendingCount: Int, actionableCount: Int) -> String {
        var lines: [String] = []
        if !isConnected {
            lines.append("迭代工作台 · 运行状态未连接")
        } else if totalWorkingCount > 0 {
            lines.append("迭代工作台 · \(totalWorkingCount) 个任务正在工作（\(breakdownText)）")
            var shown = 0
            for item in runningRequirementsAll where shown < 4 {
                let tag = (item.boundClient ?? .codex).shortLabel
                lines.append("• [\(tag)] \(item.title)")
                shown += 1
            }
            for thread in runningUnlinkedThreads where shown < 4 {
                let tag = (thread.client.flatMap(ClientID.init(rawValue:)) ?? .codex).shortLabel
                let name = (thread.title?.isEmpty == false) ? thread.title! : "活跃会话"
                lines.append("• [\(tag)] \(name)（未关联需求）")
                shown += 1
            }
            if totalWorkingCount > shown {
                lines.append("… 及另外 \(totalWorkingCount - shown) 个工作中任务")
            }
        } else {
            lines.append("迭代工作台 · 当前 0 个任务工作中")
        }
        lines.append("待推进：\(pendingCount) 项（可继续 \(actionableCount) 项）")
        return lines.joined(separator: "\n")
    }

    static func compute(
        items: [Requirement],
        activityThreads: [ActivityThread],
        activityStatus: String?,
        bridgeAvailable: Bool,
        iterationSelection: IterationSelection
    ) -> WorkingSummary {
        let activityAvailable = bridgeAvailable && activityStatus == "available"
        guard activityAvailable else {
            return WorkingSummary(
                bridgeAvailable: bridgeAvailable,
                activityAvailable: false,
                runningRequirementsInScope: [],
                runningRequirementsOtherIterations: [],
                runningUnlinkedThreads: [],
                clientCounts: []
            )
        }
        let runningThreads = activityThreads.filter { $0.status == "running" }
        var runningByThreadId: [String: ActivityThread] = [:]
        for thread in runningThreads {
            if runningByThreadId[thread.threadId] == nil {
                runningByThreadId[thread.threadId] = thread
            }
        }
        var matchedThreadIds = Set<String>()
        var inScope: [Requirement] = []
        var otherIterations: [Requirement] = []
        var counts: [ClientID: Int] = [:]

        for item in items {
            guard let tid = item.threadId, let thread = runningByThreadId[tid] else { continue }
            matchedThreadIds.insert(tid)
            if iterationSelection.includes(item) {
                inScope.append(item)
            } else {
                otherIterations.append(item)
            }
            let client = thread.client.flatMap(ClientID.init(rawValue:)) ?? item.boundClient ?? .codex
            counts[client, default: 0] += 1
        }

        var unlinked: [ActivityThread] = []
        var seenUnlinked = Set<String>()
        for thread in runningThreads {
            if matchedThreadIds.contains(thread.threadId) || seenUnlinked.contains(thread.threadId) { continue }
            seenUnlinked.insert(thread.threadId)
            unlinked.append(thread)
            let client = thread.client.flatMap(ClientID.init(rawValue:)) ?? .codex
            counts[client, default: 0] += 1
        }

        let orderedCounts = ClientID.allCases.compactMap { client -> (ClientID, Int)? in
            guard let count = counts[client], count > 0 else { return nil }
            return (client, count)
        }

        return WorkingSummary(
            bridgeAvailable: bridgeAvailable,
            activityAvailable: true,
            runningRequirementsInScope: inScope,
            runningRequirementsOtherIterations: otherIterations,
            runningUnlinkedThreads: unlinked,
            clientCounts: orderedCounts
        )
    }
}
struct RefreshItemRef: Codable, Equatable {
    let id: String
    let title: String
    let version: String?
}
struct RefreshVersionChange: Codable, Equatable {
    let id: String
    let title: String
    let from: String
    let to: String
}
struct RefreshQaWarning: Codable, Equatable {
    let id: String
    let title: String?
    let reason: String?
}
struct RefreshResultSummary: Codable, Equatable {
    let read: Int?
    let grouped: Int?
    let added: Int?
    let updated: Int?
    let removed: Int?
    let restored: Int?
    let versions: [String]?
    let qaCompleted: [String]?
    let qaWarnings: [RefreshQaWarning]?
    let addedItems: [RefreshItemRef]?
    let removedItems: [RefreshItemRef]?
    let restoredItems: [RefreshItemRef]?
    let qaCompletedItems: [RefreshItemRef]?
    let versionChanges: [RefreshVersionChange]?
    let recordedAt: String?

    var highlightLines: [String] {
        var lines: [String] = []
        if let items = addedItems, !items.isEmpty {
            lines.append("新增 \(items.count) 项：" + items.prefix(3).map(\.title).joined(separator: "、"))
        } else if let count = added, count > 0 {
            lines.append("新增 \(count) 项需求")
        }
        if let items = removedItems, !items.isEmpty {
            lines.append("移出 \(items.count) 项：" + items.prefix(3).map(\.title).joined(separator: "、"))
        } else if let count = removed, count > 0 {
            lines.append("移出 \(count) 项需求")
        }
        if let items = restoredItems, !items.isEmpty {
            lines.append("恢复 \(items.count) 项：" + items.prefix(3).map(\.title).joined(separator: "、"))
        } else if let count = restored, count > 0 {
            lines.append("恢复 \(count) 项需求")
        }
        if let items = qaCompletedItems, !items.isEmpty {
            lines.append("QA 已完成 \(items.count) 项：" + items.prefix(3).map(\.title).joined(separator: "、"))
        } else if let ids = qaCompleted, !ids.isEmpty {
            lines.append("QA 已完成 \(ids.count) 项")
        }
        if let changes = versionChanges, !changes.isEmpty {
            lines.append("版本变更 \(changes.count) 项：" + changes.prefix(2).map { "\($0.title) (\($0.from)→\($0.to))" }.joined(separator: "、"))
        }
        if let warnings = qaWarnings, !warnings.isEmpty {
            lines.append("QA 未核实 \(warnings.count) 项：" + warnings.prefix(2).map { $0.title ?? "#\($0.id)" }.joined(separator: "、"))
        }
        return lines
    }

    var warningCount: Int { qaWarnings?.count ?? 0 }

    var briefLine: String {
        let lines = highlightLines
        if !lines.isEmpty { return lines.joined(separator: " · ") }
        if let count = read { return "已核对 \(count) 项，无新增或节点变化" }
        return "已核对需求，无新增或节点变化"
    }
}
struct RefreshSnapshot: Codable {
    let status: String
    let message: String?
    let lastSuccessAt: String?
    let lastResult: RefreshResultSummary?
}
struct RepoPreflightEntry: Codable, Equatable {
    let repo: String
    let path: String?
    let pathSource: String?
    let exists: Bool
    let isGitRepo: Bool
    let expectedBranch: String?
    let currentBranch: String?
    let detached: Bool
    let head: String?
    let trackedDirty: Int
    let untracked: Int
    let dirtySample: [String]
    let status: String
    let warnings: [String]
    let errors: [String]
}
struct RepoPreflightResult: Codable, Equatable {
    let requirementId: String?
    let status: String
    let checkedAt: String
    let focusStepKey: String?
    let focusStepNumber: Int?
    let shouldPromptBeforeContinue: Bool?
    let summary: String
    let repos: [RepoPreflightEntry]

    var needsConfirmation: Bool {
        if let explicit = shouldPromptBeforeContinue { return explicit }
        return status == "error" || status == "warn"
    }
}
struct CleanupWorktreeCandidate: Codable {
    let repo: String
    let repoDir: String
    let path: String
    let branch: String?
    let dirtyCount: Int
    let merged: Bool
    let mergedInto: String?
    let safeToClean: Bool
    let reason: String
}
struct CleanupBranchCandidate: Codable {
    let repo: String
    let repoDir: String
    let branch: String
    let merged: Bool
    let mergedInto: String?
    let safeToClean: Bool
    let reason: String
}
struct CleanupSkippedCandidate: Codable {
    let repo: String
    let branch: String
    let reason: String
}
struct CleanupScanResult: Codable {
    let requirementId: String
    let checkedAt: String
    let worktrees: [CleanupWorktreeCandidate]
    let branches: [CleanupBranchCandidate]
    let skipped: [CleanupSkippedCandidate]
    let safeCount: Int
}
struct CleanupRunResult: Codable {
    let requirementId: String
    let cleanedAt: String
    let cleanedWorktrees: [[String: String]]
    let cleanedBranches: [[String: String]]
    let errors: [String]
}
struct ReleaseSummaryServiceItem: Codable {
    let id: String
    let title: String
    let version: String
    let branch: String?
    let complete: Bool
    let qaDone: Bool
    let prepDone: Bool
    let verifyDone: Bool
    let needsProdVerify: Bool
    let prodVersion: String?
    let prodReleasedAt: String?
}
struct ReleaseSummaryService: Codable {
    let service: String
    let count: Int
    let items: [ReleaseSummaryServiceItem]
}
struct ReleaseSummaryNoteItem: Codable {
    let id: String
    let title: String
    let status: String
    let note: String
}
struct ReleaseSummaryVerifyItem: Codable {
    let id: String
    let title: String
    let version: String
    let remindAt: String?
    let prodVersion: String?
    let note: String?
    let due: Bool
}
struct ReleaseSummaryClientCost: Codable {
    let tasks: Int
    let tokens: Int64
    let estimatedUSD: Double
    let actualUSD: Double
    let credits: Double?
}
struct ReleaseSummaryCost: Codable {
    let totalTokens: Int64
    let estimatedUSD: Double
    let codexActualUSD: Double?
    let byClient: [String: ReleaseSummaryClientCost]?
}
struct ReleaseDocInfo: Codable {
    let version: String?
    let title: String?
    let token: String?
    let url: String?
    let folderToken: String?
    let folderUrl: String?
    let revisionId: Int?
    let updatedAt: String?
    let status: String?
    let error: String?
}
struct ReleaseMonitorRuleInfo: Codable {
    let ruleId: String
    let kind: String?
    let kindLabel: String?
    let title: String?
    let version: Int?
    let enabled: Bool?
    let interval: String?
    let sources: [String]?
    let action: String?
}
struct ReleaseMonitorDataItem: Codable {
    let id: String
    let title: String
    let note: String?
    let tables: [String]?
}
struct ReleaseMonitorApiItem: Codable {
    let api: String
    let service: String?
    let requirementId: String?
    let requirementTitle: String?
    let source: String?
}
struct ReleaseMonitorInfo: Codable {
    let version: String?
    let activeVersion: String?
    let ruleId: String?
    let status: String?
    let stage: String?
    let enabled: Bool?
    let isPreRelease: Bool?
    let releaseDate: String?
    let activationHint: String?
    let chatId: String?
    let chatName: String?
    let botId: String?
    let botName: String?
    let botAppId: String?
    let services: [String]?
    let apis: [String]?
    let monitoredApis: [ReleaseMonitorApiItem]?
    let rules: [ReleaseMonitorRuleInfo]?
    let dataVerifyCount: Int?
    let dataVerifyItems: [ReleaseMonitorDataItem]?
    let monitorUrl: String?
    let updatedAt: String?
    let error: String?
}
struct ReleaseSummaryPayload: Codable {
    let version: String
    let totalRequirements: Int
    let completedCount: Int
    let qaDoneCount: Int
    let prepDoneCount: Int
    let prodVerifyPendingCount: Int
    let stagnantCount: Int
    let services: [ReleaseSummaryService]
    let sqlItems: [ReleaseSummaryNoteItem]
    let configItems: [ReleaseSummaryNoteItem]
    let prodVerifyQueue: [ReleaseSummaryVerifyItem]
    let conflicts: [String]?
    let releaseDoc: ReleaseDocInfo?
    let releaseMonitor: ReleaseMonitorInfo?
    let costSummary: ReleaseSummaryCost
    let copyText: String
}
struct ContinueReceipt: Codable { let status: String; let client: String?; let message: String?; let prompt: String?; let url: String?; let threadTitle: String? }
struct DraftReceipt: Codable { let status: String; let client: String?; let requestId: String?; let threadId: String?; let title: String?; let message: String?; let url: String?; let prompt: String? }
struct TokenCounts: Codable {
    let inputTokens: Int64; let cachedInputTokens: Int64; let cacheWriteInputTokens: Int64
    let outputTokens: Int64; let reasoningOutputTokens: Int64; let totalTokens: Int64
}
struct UsageSample: Codable {
    let matchedRequests: Int; let localRequestsInTimeWindow: Int
    let outputTokensPerSecond: Double?; let meanFirstTokenMs: Double?
    let attribution: String?; let directRequests: Int?; let mode: String?; let start: String?; let end: String?
    var coverage: String { "\(matchedRequests)/\(localRequestsInTimeWindow) 条请求" }
}
struct GatewayConnection: Codable {
    let status: String; let lastSyncAt: String?; let message: String?
    let backfillComplete: Bool?; let backfillLoaded: Int?; let backfillTotal: Int?
}
struct TokenPricing: Codable {
    let model: String; let inputPerMillion: Double; let cachedInputPerMillion: Double; let outputPerMillion: Double
    let verifiedAt: String
}
struct TokenCost: Codable {
    let model: String; let estimatedUSD: Double; let inputUSD: Double; let cachedInputUSD: Double
    let cacheWriteInputUSD: Double; let outputUSD: Double; let actualUSD: Double?
    let billedRequests: Int; let gatewayRequests: Int; let actualComplete: Bool; let inferredRequests: Int
    let pricedRequests: Int?; let unpricedRequests: Int?
    let pricingSource: String?; let pricingVerifiedAt: String?; let models: [String]?
}
struct RequirementUsage: Codable {
    let threadId: String; let client: String?; let status: String; let usage: TokenCounts
    let primaryTotalTokens: Int64; let descendantThreads: Int; let requests: Int
    let lastUsageAt: String?; let sample: UsageSample?
    let cost: TokenCost?
    let credits: Double?
    let note: String?
}
struct UsageSnapshot: Codable {
    let status: String; let indexedAt: String?; let sampleStart: String?; let sampleEnd: String?
    let sampleUpdatedAt: String?; let sampleError: String?; let message: String?
    let items: [String: RequirementUsage]
    let gateway: GatewayConnection?
    let pricing: TokenPricing?
}

func usd(_ value: Double) -> String {
    let formatter = NumberFormatter(); formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .currency; formatter.currencyCode = "USD"
    return formatter.string(from: NSNumber(value: value)) ?? String(format: "$%.2f", value)
}

func compactTokens(_ value: Int64) -> String {
    if value >= 1_000_000_000 { return String(format: "%.2fB", Double(value) / 1_000_000_000) }
    if value >= 1_000_000 { return String(format: "%.2fM", Double(value) / 1_000_000) }
    if value >= 1_000 { return String(format: "%.1fK", Double(value) / 1_000) }
    return String(value)
}

func exactTokens(_ value: Int64) -> String {
    let formatter = NumberFormatter(); formatter.numberStyle = .decimal
    return formatter.string(from: NSNumber(value: value)) ?? String(value)
}

func usageDate(_ value: String?, time: Bool = false) -> String {
    guard let value else { return "—" }
    let parser = ISO8601DateFormatter(); parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    guard let date = parser.date(from: value) ?? plain.date(from: value) else { return "—" }
    let formatter = DateFormatter(); formatter.dateFormat = time ? "MM/dd HH:mm" : "MM/dd"
    return formatter.string(from: date)
}

struct WorkbenchTimestamps: Codable, Equatable {
    let feishuVerifiedAt: String?
    let localUpdatedAt: String?
}

struct TestTokenSummary: Codable, Equatable {
    let configured: Bool
    let updatedAt: String?
    let last4: String?
    let isToday: Bool

    static let empty = TestTokenSummary(configured: false, updatedAt: nil, last4: nil, isToday: false)
}

struct TestTokenStore {
    let path: String

    private struct StoredRecord: Codable {
        let token: String
        let updatedAt: String?
    }

    func readSummary() -> TestTokenSummary {
        guard let data = FileManager.default.contents(atPath: path),
              let record = try? JSONDecoder().decode(StoredRecord.self, from: data) else {
            return .empty
        }
        let token = record.token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { return .empty }
        let last4 = token.count >= 4 ? String(token.suffix(4)) : token
        var isToday = false
        if let updatedAt = record.updatedAt {
            let parser = ISO8601DateFormatter(); parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let plain = ISO8601DateFormatter()
            if let date = parser.date(from: updatedAt) ?? plain.date(from: updatedAt) {
                isToday = Calendar.current.isDateInToday(date)
            }
        }
        return TestTokenSummary(configured: true, updatedAt: record.updatedAt, last4: last4, isToday: isToday)
    }

    @discardableResult
    func save(_ rawToken: String) throws -> TestTokenSummary {
        let trimmed = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return clear()
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let nowISO = formatter.string(from: Date())
        let record = StoredRecord(token: trimmed, updatedAt: nowISO)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        var data = try encoder.encode(record)
        data.append(10)
        let url = URL(fileURLWithPath: path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmp = URL(fileURLWithPath: path + ".tmp-\(ProcessInfo.processInfo.processIdentifier)")
        try data.write(to: tmp, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
        _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        return readSummary()
    }

    @discardableResult
    func clear() -> TestTokenSummary {
        try? FileManager.default.removeItem(atPath: path)
        return .empty
    }
}

struct QingzhouLaneSummary: Codable, Equatable {
    let enabled: Bool
    let input: String?
    let iteration: String?
    let mode: String?
    let baggage: String?
    let services: [String]?
    let serviceCount: Int?
    let updatedAt: String?

    static let empty = QingzhouLaneSummary(
        enabled: false,
        input: "",
        iteration: nil,
        mode: nil,
        baggage: "",
        services: nil,
        serviceCount: nil,
        updatedAt: nil
    )
}

struct QingzhouLaneActionResponse: Codable {
    let qingzhouLane: QingzhouLaneSummary?
    let message: String?
}

struct QingzhouLaneStore {
    let path: String

    func readSummary() -> QingzhouLaneSummary {
        guard let data = FileManager.default.contents(atPath: path),
              let record = try? JSONDecoder().decode(QingzhouLaneSummary.self, from: data) else {
            return .empty
        }
        return record
    }
}

struct ClientCapabilities: Codable, Equatable {
    let directContinue: Bool
    let deepLinkThread: Bool
    let deepLinkDraftPrefill: Bool
    let autoBindDraft: Bool
    let renameThread: Bool
    let activityMonitoring: Bool
    let tokenUsage: Bool
}

struct ClientStatus: Codable, Equatable {
    let id: String
    let name: String
    let shortName: String
    let appName: String
    let appPath: String?
    let installed: Bool
    let dataAvailable: Bool
    let capabilities: ClientCapabilities
    let detail: String
}

struct ScheduleNode: Codable, Equatable {
    let key: String
    let name: String
    let owner: String
    let multiOwner: Bool?
    let startDate: String
    let endDate: String
    let days: Double?
    let hours: Double
    var effectiveDays: Double { days ?? (hours / 8.0) }
}
struct ScheduleStory: Codable, Equatable {
    let id: String
    let title: String
    let url: String
    let priority: String
    let groupId: String?
    let totalDays: Double?
    let totalHours: Double
    let nodes: [ScheduleNode]
    var effectiveDays: Double { totalDays ?? (totalHours / 8.0) }
}
struct ScheduleDevWindow: Codable, Equatable {
    let startDate: String
    let endDate: String
}
struct ScheduleTailWindow: Codable, Equatable {
    let days: Int
    let integrationStart: String
    let integrationEnd: String
    let smokeStart: String
    let smokeEnd: String
}
struct IterationSchedulePlan: Codable, Equatable {
    let version: String
    let owner: String
    let startDate: String
    let endDate: String
    let excludedDates: [String]?
    let workingDayCount: Int
    let hoursPerDay: Double?
    let devWindow: ScheduleDevWindow
    let tailWindow: ScheduleTailWindow
    let targetDays: Double?
    let allocatedDays: Double?
    let targetHours: Double
    let allocatedHours: Double
    let storyCount: Int
    let stories: [ScheduleStory]
    let markdown: String
    var effectiveAllocatedDays: Double { allocatedDays ?? (allocatedHours / (hoursPerDay ?? 8.0)) }
}
struct IterationScheduleRecord: Codable, Equatable {
    let version: String
    let startDate: String
    let endDate: String
    let excludedDates: [String]?
    let excludedDatesInput: String?
    let totalDays: Double?
    let totalHours: Double
    let tailDays: Int
    var effectiveDays: Double { totalDays ?? (totalHours / 8.0) }
    let threadId: String?
    let threadClient: String?
    let threadTitle: String?
    let draftMarker: String?
    let draftClient: String?
    let draftAt: String?
    let draftStatus: String?
    let executionStatus: String?
    let executionNote: String?
    let lastExecutedAt: String?
    let plan: IterationSchedulePlan?
    let updatedAt: String?
}
struct ScheduleLaunchReceipt: Codable {
    let mode: String
    let version: String
    let client: String
    let marker: String?
    let threadId: String?
    let threadTitle: String?
    let url: String?
    let prompt: String
    let record: IterationScheduleRecord
}

struct OcrRuntimeStatus: Codable, Equatable {
    let installed: Bool
    let ocrPath: String?
    let qoderCliInstalled: Bool?
    let qoderSkillInstalled: Bool?
    let readyForQoderDelegate: Bool?
}

struct OcrReviewFileEntry: Codable, Equatable {
    let path: String
    let status: String?
    let insertions: Int?
    let deletions: Int?
}

struct OcrReviewRepoReport: Codable, Equatable {
    let repo: String
    let path: String
    let branch: String?
    let mode: String
    let from: String?
    let to: String?
    let mergeBase: String?
    let totalFiles: Int
    let reviewableCount: Int
    let excludedCount: Int
    let totalInsertions: Int
    let totalDeletions: Int
    let reviewableFiles: [OcrReviewFileEntry]?
    let uncommittedNote: String?
    let error: String?
}

struct OcrReviewPacket: Codable, Equatable {
    let requirementId: String
    let title: String
    let version: String
    let engine: String
    let model: String
    let generatedAt: String
    let qoderSkillInstalled: Bool?
    let qoderCliInstalled: Bool?
    let totalReviewable: Int
    let totalExcluded: Int
    let totalInsertions: Int
    let totalDeletions: Int
    let rulePatterns: [String]
    let primaryRepoPath: String
    let packetPath: String
    let promptPath: String
    let qoderCommand: String
    let prompt: String
    let repos: [OcrReviewRepoReport]
    let summary: String
}

struct SelfUpdateStatus: Codable, Equatable {
    let status: String
    let step: String?
    let message: String?
    let fromCommit: String?
    let toCommit: String?
    let pid: Int?
    let startedAt: String?
    let finishedAt: String?
    let rebuiltApp: Bool?
    let restartedAgent: Bool?
    let updatedDeps: Bool?
    let logPath: String?
}

struct SelfUpdateStartResponse: Codable {
    let accepted: Bool?
    let alreadyRunning: Bool?
    let upToDate: Bool?
    let message: String?
    let status: SelfUpdateStatus?
}

struct McpServerStatus: Codable, Equatable {
    let configured: Bool
    let endpoint: String?
    let label: String?
}

struct McpStatusSummary: Codable, Equatable {
    let efficiency: McpServerStatus?
    let observability: McpServerStatus?
}

struct BridgeSnapshot: Codable {
    let activeClient: String?
    let clients: [ClientStatus]?
    let mcp: McpStatusSummary?
    let items: [Requirement]?
    let testToken: TestTokenSummary?
    let qingzhouLane: QingzhouLaneSummary?
    let ocr: OcrRuntimeStatus?
    let selfUpdate: SelfUpdateStatus?
    let activity: ActivitySnapshot
    let requirementRefresh: RefreshSnapshot
    let continuations: [String: ContinueReceipt?]
    let usage: UsageSnapshot?
    let drafts: [String: DraftReceipt]?
    let schedules: [String: IterationScheduleRecord]?
    let timestamps: WorkbenchTimestamps?
}

enum NativeStoreError: LocalizedError {
    case unreadable, invalidData
    var errorDescription: String? {
        switch self {
        case .unreadable: return "暂时无法读取进度记录，请稍后刷新。"
        case .invalidData: return "进度记录格式无法识别，原数据已保留。"
        }
    }
}

struct NativeStore {
    let path: String
    func read() throws -> [Requirement] {
        var database: OpaquePointer?
        guard sqlite3_open_v2(path, &database, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK, let database else {
            if let database { sqlite3_close(database) }
            throw NativeStoreError.unreadable
        }
        defer { sqlite3_close(database) }
        sqlite3_busy_timeout(database, 250)
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, "SELECT data FROM requirements ORDER BY rowid", -1, &statement, nil) == SQLITE_OK else { throw NativeStoreError.unreadable }
        defer { sqlite3_finalize(statement) }
        var items: [Requirement] = []
        var state = sqlite3_step(statement)
        while state == SQLITE_ROW {
            guard let value = sqlite3_column_text(statement, 0) else { throw NativeStoreError.invalidData }
            let data = Data(String(cString: value).utf8)
            guard let item = try? JSONDecoder().decode(Requirement.self, from: data) else { throw NativeStoreError.invalidData }
            items.append(item)
            state = sqlite3_step(statement)
        }
        guard state == SQLITE_DONE else { throw NativeStoreError.unreadable }
        return items
    }

    func readLatestRefresh() -> (at: String?, summary: RefreshResultSummary?) {
        var database: OpaquePointer?
        guard sqlite3_open_v2(path, &database, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK, let database else {
            if let database { sqlite3_close(database) }
            return (nil, nil)
        }
        defer { sqlite3_close(database) }
        sqlite3_busy_timeout(database, 250)
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, "SELECT at, data FROM events WHERE kind='requirements_refreshed' ORDER BY id DESC LIMIT 1", -1, &statement, nil) == SQLITE_OK else {
            return (nil, nil)
        }
        defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW else { return (nil, nil) }
        let at = sqlite3_column_text(statement, 0).map { String(cString: $0) }
        let summary = sqlite3_column_text(statement, 1).flatMap { ptr -> RefreshResultSummary? in
            let data = Data(String(cString: ptr).utf8)
            return try? JSONDecoder().decode(RefreshResultSummary.self, from: data)
        }
        return (summary?.recordedAt ?? at, summary)
    }

    func readLatestLocalUpdate() -> String? {
        var database: OpaquePointer?
        guard sqlite3_open_v2(path, &database, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK, let database else {
            if let database { sqlite3_close(database) }
            return nil
        }
        defer { sqlite3_close(database) }
        sqlite3_busy_timeout(database, 250)
        for sql in [
            "SELECT at FROM events WHERE kind='requirement_imported' ORDER BY id DESC LIMIT 1",
            "SELECT at FROM events WHERE kind!='requirements_refreshed' ORDER BY id DESC LIMIT 1",
        ] {
            var statement: OpaquePointer?
            if sqlite3_prepare_v2(database, sql, -1, &statement, nil) == SQLITE_OK {
                defer { sqlite3_finalize(statement) }
                if sqlite3_step(statement) == SQLITE_ROW, let ptr = sqlite3_column_text(statement, 0) {
                    return String(cString: ptr)
                }
            }
        }
        return nil
    }

    func readActiveClient() -> ClientID? {
        var database: OpaquePointer?
        guard sqlite3_open_v2(path, &database, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK, let database else {
            if let database { sqlite3_close(database) }
            return nil
        }
        defer { sqlite3_close(database) }
        sqlite3_busy_timeout(database, 250)
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, "SELECT value FROM settings WHERE key='activeClient' LIMIT 1", -1, &statement, nil) == SQLITE_OK else {
            return nil
        }
        defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW, let ptr = sqlite3_column_text(statement, 0) else { return nil }
        let raw = String(cString: ptr)
        if let decoded = try? JSONDecoder().decode(String.self, from: Data(raw.utf8)), let client = ClientID(rawValue: decoded) {
            return client
        }
        return ClientID(rawValue: raw.trimmingCharacters(in: CharacterSet(charactersIn: "\" \n\r\t")))
    }

    func readIterationSchedules() -> [String: IterationScheduleRecord] {
        var database: OpaquePointer?
        guard sqlite3_open_v2(path, &database, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK, let database else {
            if let database { sqlite3_close(database) }
            return [:]
        }
        defer { sqlite3_close(database) }
        sqlite3_busy_timeout(database, 250)
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, "SELECT key, value FROM settings WHERE key LIKE 'iteration_schedule:%'", -1, &statement, nil) == SQLITE_OK else {
            return [:]
        }
        defer { sqlite3_finalize(statement) }
        var out: [String: IterationScheduleRecord] = [:]
        while sqlite3_step(statement) == SQLITE_ROW {
            guard let keyPtr = sqlite3_column_text(statement, 0),
                  let valPtr = sqlite3_column_text(statement, 1) else { continue }
            let key = String(cString: keyPtr)
            let raw = String(cString: valPtr)
            let version = String(key.dropFirst("iteration_schedule:".count))
            if let decoded = try? JSONDecoder().decode(IterationScheduleRecord.self, from: Data(raw.utf8)) {
                out[version] = decoded
            }
        }
        return out
    }
}
