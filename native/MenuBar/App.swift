import AppKit
import ApplicationServices

struct AppConfiguration: Decodable { let workspace: String; let callerThreadId: String }

enum BlockerFilter: Equatable {
    case all
    case working
    case ready
    case kind(BlockerKind)
}

enum RightPaneMode: Int {
    case releaseOverview = 0
    case detail = 1
    case schedule = 2
}

final class ActionButton: NSButton {
    var handler: (() -> Void)?
    private var accentColor: NSColor?
    private var primaryAccent = false
    private var chipStyle = false
    private var chipSelected = false
    private var hovered = false
    private var hoverArea: NSTrackingArea?

    init(_ title: String, action: @escaping () -> Void) {
        super.init(frame: .zero)
        self.title = title; self.handler = action; target = self; self.action = #selector(invoke)
        bezelStyle = .rounded; controlSize = .small; font = .systemFont(ofSize: 11)
        setContentHuggingPriority(.required, for: .horizontal)
    }
    required init?(coder: NSCoder) { fatalError() }
    @objc private func invoke() { handler?() }

    func accent(_ color: NSColor, primary: Bool = false) {
        accentColor = color; primaryAccent = primary; chipStyle = false; chipSelected = false
        font = .systemFont(ofSize: 12, weight: .medium)
        needsDisplay = true
    }

    func chip(_ color: NSColor, selected: Bool = false) {
        accentColor = color; primaryAccent = false; chipStyle = true; chipSelected = selected
        font = .systemFont(ofSize: 11, weight: selected ? .semibold : .medium)
        needsDisplay = true
    }

    override var intrinsicContentSize: NSSize {
        let size = super.intrinsicContentSize
        if chipStyle {
            let label = NSAttributedString(string: title, attributes: [.font: font ?? NSFont.systemFont(ofSize: 11)])
            return NSSize(width: ceil(label.size().width) + 18, height: 24)
        }
        return NSSize(width: size.width + (accentColor == nil ? 0 : 8), height: max(28, size.height))
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea { removeTrackingArea(hoverArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area); hoverArea = area
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
    override func becomeFirstResponder() -> Bool { let result = super.becomeFirstResponder(); needsDisplay = true; return result }
    override func resignFirstResponder() -> Bool { let result = super.resignFirstResponder(); needsDisplay = true; return result }

    override func draw(_ dirtyRect: NSRect) {
        guard let color = accentColor else { super.draw(dirtyRect); return }
        let radius: CGFloat = chipStyle ? 10 : 8
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: radius, yRadius: radius)
        if chipStyle {
            let opacity: CGFloat = !isEnabled ? 0.04 : chipSelected ? 0.92 : (isHighlighted ? 0.22 : hovered ? 0.16 : 0.08)
            color.withAlphaComponent(opacity).setFill(); path.fill()
            color.withAlphaComponent(chipSelected ? 0.95 : (hovered ? 0.34 : 0.18)).setStroke()
            path.lineWidth = chipSelected ? 1.0 : 0.6; path.stroke()
            if window?.firstResponder === self && isEnabled {
                PanelStyle.blue.setStroke(); path.lineWidth = 2; path.stroke()
            }
            let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let paragraph = NSMutableParagraphStyle(); paragraph.alignment = .center; paragraph.lineBreakMode = .byTruncatingTail
            let foreground: NSColor = !isEnabled ? .tertiaryLabelColor : chipSelected ? (dark ? PanelStyle.rgb(0x132330) : .white) : color
            let label = NSAttributedString(string: title, attributes: [.font: font ?? NSFont.systemFont(ofSize: 11), .foregroundColor: foreground, .paragraphStyle: paragraph])
            let height = label.size().height
            label.draw(in: NSRect(x: 6, y: (bounds.height - height) / 2, width: max(0, bounds.width - 12), height: height))
            return
        }
        let opacity: CGFloat = isEnabled ? (primaryAccent ? 1 : (isHighlighted ? 0.20 : hovered ? 0.15 : 0.08)) : 0.06
        let fill: NSColor
        if primaryAccent && isEnabled {
            if color == PanelStyle.blue {
                fill = PanelStyle.rgb(isHighlighted ? 0x1C55AF : hovered ? 0x2E75E6 : 0x2469D8)
            } else {
                fill = color.withAlphaComponent(isHighlighted ? 0.85 : hovered ? 0.95 : 1)
            }
        } else {
            fill = color
        }
        fill.withAlphaComponent(opacity).setFill(); path.fill()
        if primaryAccent && isEnabled {
            NSGradient(starting: NSColor.white.withAlphaComponent(0), ending: NSColor.white.withAlphaComponent(isHighlighted ? 0.02 : 0.12))?.draw(in: path, angle: 90)
        }
        color.withAlphaComponent(isEnabled ? 0.16 : 0.06).setStroke(); path.lineWidth = 0.5; path.stroke()
        if window?.firstResponder === self && isEnabled {
            PanelStyle.blue.setStroke(); path.lineWidth = 2; path.stroke()
        }
        let paragraph = NSMutableParagraphStyle(); paragraph.alignment = .center; paragraph.lineBreakMode = .byTruncatingTail
        let foreground: NSColor = !isEnabled ? .tertiaryLabelColor : primaryAccent ? .white : color
        let label = NSAttributedString(string: title, attributes: [.font: font ?? NSFont.systemFont(ofSize: 12), .foregroundColor: foreground, .paragraphStyle: paragraph])
        let height = label.size().height
        label.draw(in: NSRect(x: 8, y: (bounds.height - height) / 2, width: max(0, bounds.width - 16), height: height))
    }
}

func text(_ value: String, size: CGFloat = 12, weight: NSFont.Weight = .regular, color: NSColor = .labelColor, lines: Int = 1) -> NSTextField {
    let label = NSTextField(wrappingLabelWithString: value)
    label.font = .systemFont(ofSize: size, weight: weight); label.textColor = color
    label.maximumNumberOfLines = lines; label.lineBreakMode = lines == 1 ? .byTruncatingTail : .byWordWrapping
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return label
}

final class TopStackView: NSStackView {
    override var isFlipped: Bool { true }
}

func stack(_ views: [NSView] = [], horizontal: Bool = false, spacing: CGFloat = 8) -> NSStackView {
    let result = TopStackView(views: views)
    result.orientation = horizontal ? .horizontal : .vertical
    result.alignment = horizontal ? .centerY : .leading; result.spacing = spacing
    result.distribution = .fill
    return result
}

func spacer() -> NSView {
    let result = NSView()
    result.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    return result
}

func pin(_ view: NSView, inside parent: NSView, inset: CGFloat = 0) {
    view.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
        view.leadingAnchor.constraint(equalTo: parent.leadingAnchor, constant: inset),
        view.trailingAnchor.constraint(equalTo: parent.trailingAnchor, constant: -inset),
        view.topAnchor.constraint(equalTo: parent.topAnchor, constant: inset),
        view.bottomAnchor.constraint(equalTo: parent.bottomAnchor, constant: -inset),
    ])
}

func statusColor(_ status: String) -> NSColor {
    switch status {
    case "done", "completed", "idle": return PanelStyle.teal
    case "running", "testing": return PanelStyle.blue
    case "waiting", "stale", "unknown": return PanelStyle.amber
    default: return .secondaryLabelColor
    }
}

func blockerColor(_ kind: BlockerKind) -> NSColor {
    switch kind {
    case .ready: return PanelStyle.teal
    case .confirm: return PanelStyle.blue
    case .frontend: return PanelStyle.violet
    case .token: return PanelStyle.red
    case .qa: return PanelStyle.amber
    case .other, .none: return .secondaryLabelColor
    }
}

func tierColor(_ tier: String?) -> NSColor {
    switch tier {
    case "L0": return PanelStyle.teal
    case "L1": return PanelStyle.blue
    case "L2": return PanelStyle.violet
    default: return .secondaryLabelColor
    }
}

func clientColor(_ client: ClientID) -> NSColor {
    switch client {
    case .codex: return PanelStyle.blue
    case .antigravity: return PanelStyle.teal
    case .qoder: return PanelStyle.violet
    }
}

func blockerIcon(_ kind: BlockerKind) -> String {
    switch kind {
    case .ready: return "play.circle.fill"
    case .confirm: return "person.crop.circle.badge.questionmark"
    case .frontend: return "macwindow"
    case .token: return "key.fill"
    case .qa: return "checkmark.shield"
    case .other: return "exclamationmark.triangle"
    case .none: return "circle"
    }
}

func preflightColor(_ status: String) -> NSColor {
    switch status {
    case "ok": return PanelStyle.teal
    case "warn": return PanelStyle.amber
    case "error": return PanelStyle.red
    case "empty": return PanelStyle.violet
    default: return .secondaryLabelColor
    }
}

func preflightLabel(_ status: String) -> String {
    switch status {
    case "ok": return "预检通过"
    case "warn": return "需留意"
    case "error": return "有风险"
    case "empty": return "未登记仓库"
    default: return "待预检"
    }
}

func pathSourceLabel(_ source: String?) -> String {
    switch source {
    case "worktree": return "Worktree"
    case "recorded": return "已登记目录"
    case "recorded_missing": return "登记目录缺失"
    case "workspace": return "Workspace"
    default: return source ?? ""
    }
}

func compactTimestamp(_ value: String?) -> String {
    guard let value else { return "—" }
    let parser = ISO8601DateFormatter(); parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    guard let date = parser.date(from: value) ?? plain.date(from: value) else { return "—" }
    let formatter = DateFormatter()
    formatter.dateFormat = Calendar.current.isDateInToday(date) ? "今日 HH:mm" : "MM/dd HH:mm"
    return formatter.string(from: date)
}

@MainActor
final class WorkbenchController: NSViewController, NSSearchFieldDelegate {
    let configuration: AppConfiguration
    let workflow: [WorkflowStep]
    let store: NativeStore
    let tokenStore: TestTokenStore
    let laneStore: QingzhouLaneStore
    let bridge: BridgeClient
    var onStatusChanged: (([Requirement], WorkingSummary) -> Void)?
    var onQuit: (() -> Void)?
    var onLayoutChanged: (() -> Void)?
    var onModalPresentationChanged: ((Bool) -> Void)?
    var onRequestClosePopover: (() -> Void)?
    var items: [Requirement] = []
    private var hasBridgeItems = false
    var activity: [String: ActivityThread] = [:]
    var activityThreads: [ActivityThread] = []
    var activityStatus: String?
    var workingCardExpanded = true
    var isPanelVisible = false
    var pendingRender = false
    var receipts: [String: ContinueReceipt?] = [:]
    var drafts: [String: DraftReceipt] = [:]
    var preparingDrafts = Set<String>()
    var tokenUsage: UsageSnapshot?
    var bridgeAvailable = false
    var sending = Set<String>()
    var continuingCheck = Set<String>()
    var preflights: [String: RepoPreflightResult] = [:]
    var preflighting = Set<String>()
    var preflightErrors: [String: String] = [:]
    var expandedPreflightDirty = Set<String>()
    var ocrStatus: OcrRuntimeStatus?
    var selfUpdateStatus: SelfUpdateStatus?
    var updatingWorkbench = false
    var selfUpdatePollTimer: Timer?
    var lastNotifiedUpdateFinishedAt: String?
    var reviewPackets: [String: OcrReviewPacket] = [:]
    var preparingReview = Set<String>()
    var reviewErrors: [String: String] = [:]
    var rightMode: RightPaneMode = .releaseOverview
    var loadedReleaseVersion: String?
    var showingReleaseOverview: Bool {
        get { rightMode == .releaseOverview }
        set { if newValue { rightMode = .releaseOverview } }
    }
    var showingScheduleView: Bool {
        get { rightMode == .schedule }
        set { if newValue { rightMode = .schedule } }
    }
    var releaseSummary: ReleaseSummaryPayload?
    var loadingReleaseSummary = false
    var iterationSchedules: [String: IterationScheduleRecord] = [:]
    var scheduleInputVersion: String?
    var savingSchedule = false
    var launchingSchedule = false
    let scheduleStartField = NSTextField()
    let scheduleEndField = NSTextField()
    let scheduleExcludeField = NSTextField()
    let scheduleHoursField = NSTextField()
    let scheduleButton = ActionButton("自动排期") {}
    var cleanupScans: [String: CleanupScanResult] = [:]
    var scanningCleanup = Set<String>()
    var runningCleanup = Set<String>()
    var analyzingRelease = Set<String>()
    var analyzingIteration = false
    var settingUpMonitor = false
    var togglingMonitor = false
    var monitorApisExpanded = false
    var selectedID: String?
    var initializedDetailID: String?
    var expandedSteps = Set<String>()
    var expandedRepos = Set<String>()
    var expandedUsage = Set<String>()
    var expandedDagPipeline = Set<String>()
    var expandedExtraDocs = Set<String>()
    var docPreviewWindow: NSWindow?
    var blockerFilter: BlockerFilter = .all
    var refreshSnapshot: RefreshSnapshot?
    var refreshSummaryExpanded = false
    var timestamps = WorkbenchTimestamps(feishuVerifiedAt: nil, localUpdatedAt: nil)
    var storedRefreshAt: String?
    var storedRefreshSummary: RefreshResultSummary?
    var storedLocalUpdatedAt: String?
    var localLoading = false
    var bridgeLoading = false
    var lastBridgeRecovery: Date?
    var localSignature: Data?
    var bridgeSignature: Data?
    var latestRefresh: String?
    var noticeText: String?
    var activeClient: ClientID = ClientID(rawValue: UserDefaults.standard.string(forKey: "selectedWorkbenchClient") ?? "") ?? .codex
    var clientStatuses: [ClientStatus] = []
    var switchingClient = false
    var iterationSelection = IterationSelection(version: UserDefaults.standard.string(forKey: "selectedSOMIteration"))
    let iterationPicker = NSPopUpButton(frame: .zero, pullsDown: false)
    let clientSwitcher = NSSegmentedControl(labels: ["Codex", "Antigravity", "Qoder"], trackingMode: .selectOne, target: nil, action: nil)
    var clientRow: NSStackView?
    var testTokenSummary: TestTokenSummary = .empty
    let testTokenField = NSSecureTextField()
    let testTokenSaveButton = ActionButton("保存") {}
    let testTokenClearButton = ActionButton("清空") {}
    let testTokenIcon = symbol("key.fill", color: .secondaryLabelColor, size: 12)
    var testTokenRow: NSStackView?
    var qingzhouLaneSummary: QingzhouLaneSummary = .empty
    var mcpStatus: McpStatusSummary?
    let mcpStatusButton = ActionButton("MCP") {}
    var updatingLane = false
    let laneField = NSTextField()
    let laneStatusLabel = text("未开启", size: 11, weight: .medium, color: .secondaryLabelColor)
    let laneSetButton = ActionButton("设置") {}
    let laneOffButton = ActionButton("关闭") {}
    let laneIcon = symbol("arrow.triangle.branch", color: .secondaryLabelColor, size: 12)
    var laneRow: NSStackView?
    let content = stack()
    let summary = text("正在读取进度…", size: 11, color: .secondaryLabelColor)
    let footer = text("飞书核验 —\n本地更新 —", size: 10, color: .secondaryLabelColor, lines: 2)
    let notice = text("", size: 11, color: .secondaryLabelColor, lines: 3)
    let search = NSSearchField()
    let filter = NSSegmentedControl(labels: ["待推进", "全部", "已移出"], trackingMode: .selectOne, target: nil, action: nil)
    let document = stack(spacing: 10)
    let scroll = NSScrollView()
    let rightDocument = stack(spacing: 10)
    let rightScroll = NSScrollView()
    lazy var activeDocument: NSStackView = document
    var rootPanelView: PanelRootView?
    let rightTabSwitcher = NSSegmentedControl(labels: ["发版总览", "需求详情", "自动排期"], trackingMode: .selectOne, target: nil, action: nil)
    let rightPaneMeta = text("", size: 11, color: .secondaryLabelColor)
    let back = ActionButton("‹ 返回") {}
    let more = ActionButton("•••") {}
    let workingPill = ActionButton("0 工作中") {}
    let updateWorkbenchButton = ActionButton("一键更新") {}
    let releaseOverviewButton = ActionButton("发版总览") {}
    let headingTitle = text("迭代工作台", size: 18, weight: .semibold, color: PanelStyle.ink)

    init(configuration: AppConfiguration, workflow: [WorkflowStep]) {
        self.configuration = configuration; self.workflow = workflow
        store = NativeStore(path: configuration.workspace + "/.local/workbench.sqlite")
        tokenStore = TestTokenStore(path: configuration.workspace + "/.local/test-token.json")
        laneStore = QingzhouLaneStore(path: configuration.workspace + "/.local/qingzhou-lane.json")
        bridge = BridgeClient(configurationPath: configuration.workspace + "/.local/menu-bar/bridge.json")
        super.init(nibName: nil, bundle: nil)
        testTokenSummary = tokenStore.readSummary()
        qingzhouLaneSummary = laneStore.readSummary()
    }
    required init?(coder: NSCoder) { fatalError() }

    private var effectiveFeishuVerifiedAt: String? {
        timestamps.feishuVerifiedAt ?? refreshSnapshot?.lastSuccessAt ?? storedRefreshAt
    }

    private var effectiveLocalUpdatedAt: String? {
        timestamps.localUpdatedAt ?? storedLocalUpdatedAt
    }

    private var effectiveRefreshSummary: RefreshResultSummary? {
        refreshSnapshot?.lastResult ?? storedRefreshSummary
    }

    private func updateFooter() {
        let feishu = compactTimestamp(effectiveFeishuVerifiedAt)
        let local = compactTimestamp(effectiveLocalUpdatedAt)
        let conn = bridgeAvailable ? activeClient.displayName : "\(activeClient.displayName) · 仅本地"
        footer.stringValue = "飞书核验 \(feishu)  ·  本地更新 \(local)  ·  \(conn)"
        footer.maximumNumberOfLines = 1
        footer.font = .monospacedDigitSystemFont(ofSize: 10, weight: .regular)
        footer.toolTip = "当前接入：\(activeClient.displayName) · 飞书最近核验：\(usageDate(effectiveFeishuVerifiedAt, time: true)) · 本地记录最近更新：\(usageDate(effectiveLocalUpdatedAt, time: true))"
    }

    private func currentWorkingSummary() -> WorkingSummary {
        WorkingSummary.compute(
            items: items,
            activityThreads: activityThreads,
            activityStatus: activityStatus,
            bridgeAvailable: bridgeAvailable,
            iterationSelection: iterationSelection
        )
    }

    private func notifyStatusChanged() {
        onStatusChanged?(items, currentWorkingSummary())
    }

    private func updateWorkingPill(_ summary: WorkingSummary) {
        if !summary.isConnected {
            workingPill.title = "连接未就绪"
            workingPill.chip(PanelStyle.amber, selected: false)
            workingPill.toolTip = "点击重试连接执行桥以读取实时工作状态"
            workingPill.setAccessibilityLabel("执行桥连接未就绪，点击重试")
        } else if summary.totalWorkingCount > 0 {
            workingPill.title = "● \(summary.totalWorkingCount) 工作中"
            workingPill.chip(PanelStyle.blue, selected: true)
            workingPill.toolTip = "当前 \(summary.totalWorkingCount) 个任务正在工作（\(summary.breakdownText)），点击聚焦查看"
            workingPill.setAccessibilityLabel("当前 \(summary.totalWorkingCount) 个任务正在工作")
        } else {
            workingPill.title = "0 工作中"
            workingPill.chip(.secondaryLabelColor, selected: false)
            workingPill.toolTip = "当前没有正在执行的任务或会话"
            workingPill.setAccessibilityLabel("当前 0 个任务工作中")
        }
        workingPill.invalidateIntrinsicContentSize()
    }

    private func handleWorkingPillTap() {
        let summary = currentWorkingSummary()
        if !summary.isConnected {
            refresh(includeBridge: true, allowBridgeRecovery: true)
            return
        }
        workingCardExpanded = true
        if summary.inScopeWorkingCount > 0 {
            filter.selectedSegment = 0
            blockerFilter = (blockerFilter == .working) ? .all : .working
        } else if summary.otherIterationWorkingCount > 0 {
            iterationSelection.version = "all"
            filter.selectedSegment = 0
            blockerFilter = .working
        }
        scroll.contentView.scroll(to: .zero)
        render()
    }

    private func updateTestTokenUI() {
        let s = testTokenSummary
        if s.configured {
            let tail = s.last4 ?? "****"
            let timeStr = compactTimestamp(s.updatedAt)
            if s.isToday {
                testTokenIcon.contentTintColor = PanelStyle.teal
                testTokenField.placeholderString = "已存 ····\(tail)（\(timeStr)），粘贴新值覆盖"
                testTokenField.toolTip = "今日已保存测试环境 Token（尾号 \(tail)，更新时间 \(usageDate(s.updatedAt, time: true))）。第 9 步 curl 验证会自动读取。"
            } else {
                testTokenIcon.contentTintColor = PanelStyle.amber
                testTokenField.placeholderString = "已跨天 ····\(tail)（\(timeStr)），粘贴今日 Token"
                testTokenField.toolTip = "测试环境 Token 上次更新于 \(usageDate(s.updatedAt, time: true))，可能已过期，建议粘贴今日新 Token。"
            }
            testTokenClearButton.isHidden = false
        } else {
            testTokenIcon.contentTintColor = .secondaryLabelColor
            testTokenField.placeholderString = "粘贴今日测试环境 Token，回车或点保存"
            testTokenField.toolTip = "保存后存放在本机 .local/test-token.json（0600 权限），Agent 执行第 9 步测试环境 curl 验证时可直接读取。"
            testTokenClearButton.isHidden = true
        }
    }

    @objc func saveTestToken() {
        let raw = testTokenField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else {
            showNotice("请先在输入框粘贴测试环境 Token。", warning: true)
            return
        }
        guard !raw.contains("\n") && !raw.contains("\r") else {
            showNotice("测试环境 Token 不能包含换行符。", warning: true)
            return
        }
        do {
            testTokenSummary = try tokenStore.save(raw)
            testTokenField.stringValue = ""
            updateTestTokenUI()
            let tail = testTokenSummary.last4 ?? "****"
            showNotice("已更新今日测试环境 Token（尾号 \(tail)），Agent 可直接读取验证。")
            let bridge = self.bridge
            DispatchQueue.global(qos: .utility).async {
                _ = try? bridge.request("setTestToken", fields: ["testToken": raw])
            }
        } catch {
            showNotice("保存测试环境 Token 失败：\(error.localizedDescription)", warning: true)
        }
    }

    private func clearTestTokenAction() {
        testTokenSummary = tokenStore.clear()
        testTokenField.stringValue = ""
        updateTestTokenUI()
        showNotice("已清空本地保存的测试环境 Token。")
        let bridge = self.bridge
        DispatchQueue.global(qos: .utility).async {
            _ = try? bridge.request("setTestToken", fields: ["testToken": ""])
        }
    }

    private func updateQingzhouLaneUI() {
        let lane = qingzhouLaneSummary
        laneSetButton.isEnabled = !updatingLane
        laneOffButton.isEnabled = !updatingLane
        if updatingLane {
            laneSetButton.title = "设置中…"
        } else {
            laneSetButton.title = "设置"
        }
        if lane.enabled {
            let count = lane.serviceCount ?? lane.services?.count ?? 0
            laneIcon.contentTintColor = PanelStyle.teal
            if lane.mode == "iteration", let iter = lane.iteration, !iter.isEmpty {
                laneStatusLabel.stringValue = "已开启 · \(iter)（\(count)服务）"
            } else {
                laneStatusLabel.stringValue = "已开启（\(max(1, count))项）"
            }
            laneStatusLabel.textColor = PanelStyle.teal
            let currentInput = (lane.input ?? "").isEmpty ? (lane.iteration ?? "") : (lane.input ?? "")
            laneField.placeholderString = "当前：\(currentInput)，填新迭代号或 baggage 覆盖"
            let baggageText = lane.baggage ?? ""
            let tip = "通过 Clash + 本机 Whistle 仅对 *.ali-test.xlbsoft.com / *.ali-dev.xlbsoft.com 注入：\nbaggage: \(baggageText)"
            laneField.toolTip = tip
            laneStatusLabel.toolTip = tip
            laneOffButton.isHidden = false
        } else {
            laneIcon.contentTintColor = .secondaryLabelColor
            laneStatusLabel.stringValue = "未开启"
            laneStatusLabel.textColor = .secondaryLabelColor
            let lastInput = (lane.input ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !lastInput.isEmpty {
                laneField.placeholderString = "上次：\(lastInput) · 填迭代号(如 i20261221)或直接点设置复用"
            } else {
                laneField.placeholderString = "填迭代号(如 i20261221)或完整 baggage，回车或点设置"
            }
            let tip = "填写迭代号（如 i20261221）会自动对默认 15 个前后端服务统一加泳道；也可直接粘贴完整 baggage（带 =）。仅对测试/开发域名生效，不影响线上与外网。"
            laneField.toolTip = tip
            laneStatusLabel.toolTip = tip
            laneOffButton.isHidden = true
        }
    }

    @objc func saveQingzhouLane() {
        guard !updatingLane else { return }
        let typed = laneField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = (!qingzhouLaneSummary.enabled ? (qingzhouLaneSummary.input ?? "").trimmingCharacters(in: .whitespacesAndNewlines) : "")
        let raw = typed.isEmpty ? fallback : typed
        guard !raw.isEmpty else {
            showNotice("请先输入迭代号（如 i20261221）或完整 baggage。", warning: true)
            return
        }
        guard !raw.contains("\n") && !raw.contains("\r") else {
            showNotice("泳道配置不能包含换行符。", warning: true)
            return
        }
        updatingLane = true
        updateQingzhouLaneUI()
        showNotice("正在配置轻舟测试泳道并同步本机代理…")
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> QingzhouLaneActionResponse in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("setQingzhouLane", fields: ["input": raw, "enabled": true])
                return try JSONDecoder().decode(QingzhouLaneActionResponse.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.updatingLane = false
                switch result {
                case .success(let res):
                    if let summary = res.qingzhouLane {
                        self.qingzhouLaneSummary = summary
                    } else {
                        self.qingzhouLaneSummary = self.laneStore.readSummary()
                    }
                    self.laneField.stringValue = ""
                    self.updateQingzhouLaneUI()
                    let msg = res.message ?? "已开启轻舟测试泳道。"
                    self.showNotice(msg)
                    FloatingToast.show(msg)
                case .failure(let error):
                    self.updateQingzhouLaneUI()
                    self.showNotice("设置轻舟测试泳道失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    private func disableQingzhouLaneAction() {
        guard !updatingLane else { return }
        updatingLane = true
        updateQingzhouLaneUI()
        showNotice("正在关闭轻舟测试泳道…")
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> QingzhouLaneActionResponse in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("setQingzhouLane", fields: ["input": "", "enabled": false])
                return try JSONDecoder().decode(QingzhouLaneActionResponse.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.updatingLane = false
                switch result {
                case .success(let res):
                    if let summary = res.qingzhouLane {
                        self.qingzhouLaneSummary = summary
                    } else {
                        self.qingzhouLaneSummary = self.laneStore.readSummary()
                    }
                    self.laneField.stringValue = ""
                    self.updateQingzhouLaneUI()
                    let msg = res.message ?? "已关闭轻舟测试泳道。"
                    self.showNotice(msg)
                    FloatingToast.show(msg)
                case .failure(let error):
                    self.updateQingzhouLaneUI()
                    self.showNotice("关闭轻舟测试泳道失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    override func loadView() {
        let root = PanelRootView(content: content)
        rootPanelView = root
        view = root
        preferredContentSize = PanelStyle.size
        if let rounded = NSFont.systemFont(ofSize: 18, weight: .semibold).fontDescriptor.withDesign(.rounded) { headingTitle.font = NSFont(descriptor: rounded, size: 18) }
        more.setAccessibilityLabel("更多操作"); more.handler = { [weak self] in self?.showMore() }
        more.widthAnchor.constraint(equalToConstant: 32).isActive = true
        workingPill.handler = { [weak self] in self?.handleWorkingPillTap() }
        workingPill.chip(.secondaryLabelColor, selected: false)
        iterationPicker.controlSize = .small; iterationPicker.font = .systemFont(ofSize: 11, weight: .medium)
        iterationPicker.setAccessibilityLabel("选择SOM迭代")
        iterationPicker.target = self; iterationPicker.action = #selector(iterationChanged)
        iterationPicker.widthAnchor.constraint(equalToConstant: 168).isActive = true
        let importFeishuButton = ActionButton("导入飞书") { [weak self] in self?.promptImportFeishuRequirement() }
        importFeishuButton.chip(PanelStyle.violet, selected: false)
        importFeishuButton.toolTip = "按飞书需求链接或 ID 导入纯前端/非后端主责需求（不受后端列表过滤限制）"
        let refreshButton = ActionButton("刷新需求") { [weak self] in self?.syncRequirements() }
        refreshButton.chip(PanelStyle.blue, selected: false)
        refreshButton.toolTip = "通过轻舟 MCP / Meegle 同步当前迭代需求"
        updateWorkbenchButton.chip(PanelStyle.teal, selected: false)
        updateWorkbenchButton.toolTip = "手动拉取最新工作台代码，按需热重启或重编菜单栏应用"
        updateWorkbenchButton.handler = { [weak self] in self?.triggerSelfUpdate(force: false) }
        mcpStatusButton.chip(PanelStyle.teal, selected: false)
        mcpStatusButton.toolTip = "点击实测轻舟 MCP 连通性与可用工具数"
        mcpStatusButton.handler = { [weak self] in self?.checkMcpHealthAction() }

        // Top Bar Row 1: Brand + Iteration + Working Pill + Summary + MCP + Update + Import + Refresh + More
        let heading = stack([
            symbol("square.stack.3d.up.fill", color: PanelStyle.blue, size: 22),
            headingTitle,
            iterationPicker,
            workingPill,
            summary,
            spacer(),
            mcpStatusButton,
            updateWorkbenchButton,
            importFeishuButton,
            refreshButton,
            more,
        ], horizontal: true, spacing: 8)
        content.addArrangedSubview(heading)

        // Top Bar Row 2: Client Switcher (Line 1) + Test Token & Test Lane side by side (Line 2)
        let clientCaption = text("客户端", size: 11, weight: .medium, color: .secondaryLabelColor)
        clientCaption.setContentHuggingPriority(.required, for: .horizontal)
        clientSwitcher.selectedSegment = activeClient.segmentIndex
        clientSwitcher.controlSize = .small
        clientSwitcher.font = .systemFont(ofSize: 11, weight: .medium)
        clientSwitcher.segmentDistribution = .fillEqually
        clientSwitcher.widthAnchor.constraint(equalToConstant: 244).isActive = true
        clientSwitcher.heightAnchor.constraint(equalToConstant: 24).isActive = true
        clientSwitcher.target = self; clientSwitcher.action = #selector(clientChanged)
        clientSwitcher.setAccessibilityLabel("选择接入客户端：Codex、Antigravity 或 Qoder")

        let clientStrip = stack([
            clientCaption,
            clientSwitcher,
            spacer(),
        ], horizontal: true, spacing: 8)
        clientRow = clientStrip

        let tokenCaption = text("测试 Token", size: 11, weight: .medium, color: .secondaryLabelColor)
        tokenCaption.setContentHuggingPriority(.required, for: .horizontal)
        testTokenField.controlSize = .small
        testTokenField.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        testTokenField.bezelStyle = .roundedBezel
        testTokenField.isBezeled = true
        testTokenField.drawsBackground = true
        testTokenField.target = self
        testTokenField.action = #selector(saveTestToken)
        testTokenField.setAccessibilityLabel("测试环境 Token 输入框")
        testTokenField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        testTokenField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        testTokenField.heightAnchor.constraint(equalToConstant: 24).isActive = true
        testTokenSaveButton.chip(PanelStyle.teal, selected: false)
        testTokenSaveButton.handler = { [weak self] in self?.saveTestToken() }
        testTokenSaveButton.setAccessibilityLabel("保存测试环境 Token")
        testTokenClearButton.chip(.secondaryLabelColor, selected: false)
        testTokenClearButton.handler = { [weak self] in self?.clearTestTokenAction() }
        testTokenClearButton.setAccessibilityLabel("清空测试环境 Token")

        let envDivider = NSBox()
        envDivider.boxType = .separator
        envDivider.widthAnchor.constraint(equalToConstant: 1).isActive = true
        envDivider.heightAnchor.constraint(equalToConstant: 18).isActive = true

        let laneCaption = text("测试泳道", size: 11, weight: .medium, color: .secondaryLabelColor)
        laneCaption.setContentHuggingPriority(.required, for: .horizontal)
        laneStatusLabel.setContentHuggingPriority(.required, for: .horizontal)
        laneField.controlSize = .small
        laneField.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        laneField.bezelStyle = .roundedBezel
        laneField.isBezeled = true
        laneField.drawsBackground = true
        laneField.target = self
        laneField.action = #selector(saveQingzhouLane)
        laneField.setAccessibilityLabel("轻舟测试泳道输入框")
        laneField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        laneField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        laneField.heightAnchor.constraint(equalToConstant: 24).isActive = true
        laneSetButton.chip(PanelStyle.blue, selected: false)
        laneSetButton.handler = { [weak self] in self?.saveQingzhouLane() }
        laneSetButton.setAccessibilityLabel("设置轻舟测试泳道")
        laneOffButton.chip(.secondaryLabelColor, selected: false)
        laneOffButton.handler = { [weak self] in self?.disableQingzhouLaneAction() }
        laneOffButton.setAccessibilityLabel("关闭轻舟测试泳道")

        let testEnvStrip = stack([
            testTokenIcon,
            tokenCaption,
            testTokenField,
            testTokenSaveButton,
            testTokenClearButton,
            envDivider,
            laneIcon,
            laneCaption,
            laneStatusLabel,
            laneField,
            laneSetButton,
            laneOffButton,
        ], horizontal: true, spacing: 8)
        let equalFieldWidth = laneField.widthAnchor.constraint(equalTo: testTokenField.widthAnchor)
        equalFieldWidth.priority = .defaultLow
        equalFieldWidth.isActive = true
        testTokenRow = testEnvStrip
        laneRow = testEnvStrip

        let rowDivider = NSBox()
        rowDivider.boxType = .separator
        let commandGroup = stack([clientStrip, rowDivider, testEnvStrip], spacing: 6)
        fillWidth(commandGroup)
        content.addArrangedSubview(FrostedSurface(commandGroup, accent: PanelStyle.blue, inset: 8))
        updateTestTokenUI()
        updateQingzhouLaneUI()

        // Left Pane: Work Tasks Stream
        let leftHeader = stack([
            symbol("checklist", color: PanelStyle.blue, size: 14),
            text("工作任务", size: 13, weight: .semibold, color: PanelStyle.ink),
            spacer(),
            filter,
        ], horizontal: true, spacing: 6)
        filter.selectedSegment = 0; filter.controlSize = .small; filter.font = .systemFont(ofSize: 11, weight: .medium)
        filter.segmentDistribution = .fillEqually
        filter.widthAnchor.constraint(equalToConstant: 184).isActive = true
        filter.heightAnchor.constraint(equalToConstant: 24).isActive = true
        filter.target = self; filter.action = #selector(filterChanged)
        filter.setAccessibilityLabel("需求筛选")

        search.placeholderString = "搜索需求、编号或代码库"; search.delegate = self
        search.controlSize = .regular; search.font = .systemFont(ofSize: 12); search.setAccessibilityLabel("搜索需求")
        search.heightAnchor.constraint(equalToConstant: 28).isActive = true

        scroll.hasVerticalScroller = true; scroll.autohidesScrollers = true; scroll.drawsBackground = false; scroll.borderType = .noBorder
        scroll.documentView = document
        document.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            document.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor),
            document.topAnchor.constraint(equalTo: scroll.contentView.topAnchor),
            document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
        ])
        scroll.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)

        let leftPane = stack([leftHeader, search, scroll], spacing: 8)
        fillWidth(leftPane)
        leftPane.widthAnchor.constraint(equalToConstant: PanelStyle.leftPaneWidth).isActive = true

        // Vertical Split Divider
        let paneDivider = NSBox()
        paneDivider.boxType = .separator
        paneDivider.widthAnchor.constraint(equalToConstant: 1).isActive = true

        // Right Pane: Release Overview / Requirement Detail / Auto Schedule
        rightTabSwitcher.selectedSegment = rightMode.rawValue
        rightTabSwitcher.controlSize = .regular
        rightTabSwitcher.font = .systemFont(ofSize: 12, weight: .medium)
        rightTabSwitcher.segmentDistribution = .fillEqually
        rightTabSwitcher.widthAnchor.constraint(equalToConstant: 264).isActive = true
        rightTabSwitcher.heightAnchor.constraint(equalToConstant: 26).isActive = true
        rightTabSwitcher.target = self
        rightTabSwitcher.action = #selector(rightTabChanged)
        rightTabSwitcher.setAccessibilityLabel("切换右侧面板：发版总览、需求详情或自动排期")

        let rightHeader = stack([
            rightTabSwitcher,
            spacer(),
            rightPaneMeta,
        ], horizontal: true, spacing: 8)

        rightScroll.hasVerticalScroller = true; rightScroll.autohidesScrollers = true; rightScroll.drawsBackground = false; rightScroll.borderType = .noBorder
        rightScroll.documentView = rightDocument
        rightDocument.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            rightDocument.leadingAnchor.constraint(equalTo: rightScroll.contentView.leadingAnchor),
            rightDocument.topAnchor.constraint(equalTo: rightScroll.contentView.topAnchor),
            rightDocument.widthAnchor.constraint(equalTo: rightScroll.contentView.widthAnchor),
        ])
        rightScroll.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)

        let rightPane = stack([rightHeader, rightScroll], spacing: 8)
        fillWidth(rightPane)
        rightPane.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)

        let splitRow = stack([leftPane, paneDivider, rightPane], horizontal: true, spacing: 12)
        splitRow.alignment = .top
        splitRow.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .vertical)
        NSLayoutConstraint.activate([
            leftPane.heightAnchor.constraint(equalTo: splitRow.heightAnchor),
            paneDivider.heightAnchor.constraint(equalTo: splitRow.heightAnchor),
            rightPane.heightAnchor.constraint(equalTo: splitRow.heightAnchor),
            splitRow.heightAnchor.constraint(greaterThanOrEqualToConstant: 360),
        ])
        content.addArrangedSubview(splitRow)

        notice.isHidden = true; content.addArrangedSubview(notice)
        let dismissHint = text("点击外部空白处或按 Esc 收起", size: 10, color: .tertiaryLabelColor)
        let bottom = stack([footer, spacer(), dismissHint], horizontal: true, spacing: 8)
        content.addArrangedSubview(bottom)
        fillWidth(content)
        updateFooter()
    }

    func refresh(includeBridge: Bool, allowBridgeRecovery: Bool = true) {
        if !localLoading {
            localLoading = true
            let store = self.store
            DispatchQueue.global(qos: .utility).async {
                let result = Result { () -> ([Requirement], String?, RefreshResultSummary?, String?, ClientID?, [String: IterationScheduleRecord]) in
                    let items = try store.read()
                    let latestRefresh = store.readLatestRefresh()
                    let latestLocal = store.readLatestLocalUpdate()
                    let storedClient = store.readActiveClient()
                    let storedSchedules = store.readIterationSchedules()
                    return (items, latestRefresh.at, latestRefresh.summary, latestLocal, storedClient, storedSchedules)
                }
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }; self.localLoading = false
                    switch result {
                    case .success(let (incoming, refreshAt, refreshSummary, localUpdatedAt, storedClient, storedSchedules)):
                        if self.noticeText == NativeStoreError.unreadable.localizedDescription || self.noticeText == NativeStoreError.invalidData.localizedDescription {
                            self.noticeText = nil; self.notice.isHidden = true
                        }
                        var clientChanged = false
                        if let storedClient, !self.switchingClient, storedClient != self.activeClient {
                            self.activeClient = storedClient
                            UserDefaults.standard.set(storedClient.rawValue, forKey: "selectedWorkbenchClient")
                            clientChanged = true
                        }
                        let schedulesChanged = storedSchedules != self.iterationSchedules
                        self.iterationSchedules = storedSchedules
                        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
                        var signaturePayload = (try? encoder.encode(incoming)) ?? Data()
                        if let refreshAt { signaturePayload.append(Data(refreshAt.utf8)) }
                        if let refreshSummary, let data = try? encoder.encode(refreshSummary) { signaturePayload.append(data) }
                        if let localUpdatedAt { signaturePayload.append(Data(localUpdatedAt.utf8)) }
                        let changed = (!self.hasBridgeItems && signaturePayload != self.localSignature) || clientChanged || schedulesChanged
                        if !self.hasBridgeItems {
                            self.items = incoming
                        }
                        self.storedRefreshAt = refreshAt
                        self.storedRefreshSummary = refreshSummary
                        self.storedLocalUpdatedAt = localUpdatedAt
                        self.localSignature = signaturePayload
                        self.notifyStatusChanged()
                        self.updateFooter()
                        if changed && !(self.showingScheduleView && self.isEditingScheduleField()) { self.render() }
                    case .failure(let error): self.showNotice(error.localizedDescription, warning: true)
                    }
                }
            }
        }
        guard includeBridge && !bridgeLoading else { return }
        bridgeLoading = true
        let bridge = self.bridge, workspace = configuration.workspace
        // Restore the local reader after its managed process exits. Throttle
        // failed starts; visible polling must not launch a process every 5s.
        let recoverConnection = allowBridgeRecovery && !bridgeAvailable && (lastBridgeRecovery.map { Date().timeIntervalSince($0) >= 30 } ?? true)
        if recoverConnection { lastBridgeRecovery = Date() }
        DispatchQueue.global(qos: .utility).async {
            let result = Result<Data, Error> { () -> Data in
                if recoverConnection { try bridge.ensureRunning(workspace: workspace) }
                return try bridge.request("snapshot")
            }
            DispatchQueue.main.async { [weak self] in
                self?.handleBridgeSnapshotResult(result, allowBridgeRecovery: allowBridgeRecovery)
            }
        }
    }

    private func handleBridgeSnapshotResult(_ result: Result<Data, Error>, allowBridgeRecovery: Bool) {
        self.bridgeLoading = false
        switch result {
        case .success(let data):
            do {
                let snapshot = try JSONDecoder().decode(BridgeSnapshot.self, from: data)
                let wasAvailable = self.bridgeAvailable; self.bridgeAvailable = true
                if let bridgeItems = snapshot.items, !bridgeItems.isEmpty {
                    self.hasBridgeItems = true
                    self.items = bridgeItems
                }
                // The agent's writer connection can recover SQLite's
                // WAL before the native read-only connection reopens it.
                if !wasAvailable { self.refresh(includeBridge: false) }
                if !self.switchingClient, let rawClient = snapshot.activeClient, let parsed = ClientID(rawValue: rawClient) {
                    self.activeClient = parsed
                    UserDefaults.standard.set(parsed.rawValue, forKey: "selectedWorkbenchClient")
                }
                if let clients = snapshot.clients { self.clientStatuses = clients }
                if let mcp = snapshot.mcp {
                    self.mcpStatus = mcp
                    self.updateMcpStatusUI()
                }
                if let ocr = snapshot.ocr { self.ocrStatus = ocr }
                if let update = snapshot.selfUpdate { self.applySelfUpdateStatus(update, fromPoll: false) }
                if let tokenSummary = snapshot.testToken {
                    self.testTokenSummary = tokenSummary
                    self.updateTestTokenUI()
                }
                if let laneSummary = snapshot.qingzhouLane, !self.updatingLane {
                    self.qingzhouLaneSummary = laneSummary
                    self.updateQingzhouLaneUI()
                }
                self.activityStatus = snapshot.activity.status
                self.activityThreads = snapshot.activity.threads
                self.activity = Dictionary(snapshot.activity.threads.map { ($0.threadId, $0) }, uniquingKeysWith: { first, _ in first })
                self.receipts = snapshot.continuations
                let draftStates = snapshot.drafts ?? [:]
                if self.drafts.mapValues({ $0.status }) != draftStates.mapValues({ $0.status }) {
                    self.drafts = draftStates
                    self.refresh(includeBridge: false)
                }
                if let incomingSchedules = snapshot.schedules, incomingSchedules != self.iterationSchedules {
                    self.iterationSchedules = incomingSchedules
                    if self.showingScheduleView && !self.isEditingScheduleField() { self.render() }
                }
                self.tokenUsage = snapshot.usage
                self.refreshSnapshot = snapshot.requirementRefresh
                if let ts = snapshot.timestamps { self.timestamps = ts }
                self.notifyStatusChanged()
                self.updateFooter()
                if snapshot.requirementRefresh.status == "running" {
                    self.showNotice(snapshot.requirementRefresh.message ?? "正在同步飞书需求…")
                } else if self.latestRefresh != snapshot.requirementRefresh.status && ["succeeded", "failed"].contains(snapshot.requirementRefresh.status) {
                    self.showNotice(snapshot.requirementRefresh.message ?? "同步已结束", warning: snapshot.requirementRefresh.status == "failed")
                    if snapshot.requirementRefresh.status == "succeeded" { self.refreshSummaryExpanded = true }
                    self.refresh(includeBridge: false)
                }
                self.latestRefresh = snapshot.requirementRefresh.status
                // Poll timestamps do not require rebuilding native cards.
                var usageState: [String: Any] = [:]
                if let usage = snapshot.usage {
                    usageState = (try JSONSerialization.jsonObject(with: JSONEncoder().encode(usage))) as? [String: Any] ?? [:]
                    usageState.removeValue(forKey: "indexedAt")
                }
                let activitySignature: [[String: String]] = snapshot.activity.threads.map {
                    ["id": $0.threadId, "status": $0.status, "client": $0.client ?? "", "title": $0.title ?? ""]
                }
                let receiptsSignature: [String: String] = snapshot.continuations.mapValues { $0?.status ?? "" }
                let draftsSignature: [String: String] = draftStates.mapValues { "\($0.status):\($0.client ?? "")" }
                let itemsSignature: [[String: Any]] = (snapshot.items ?? []).map { it in
                    let doneSteps = (it.steps ?? [:]).values.filter { $0.status == "done" || $0.status == "exempt" }.count
                    return [
                        "id": it.id,
                        "step": it.currentStep ?? "",
                        "next": it.nextAction ?? "",
                        "att": it.attention ?? "",
                        "mode": it.deliveryMode ?? "",
                        "thread": it.threadId ?? "",
                        "doneSteps": doneSteps,
                        "dagDone": it.dagSummary?.done ?? -1,
                        "dagTotal": it.dagSummary?.total ?? -1,
                        "dagKey": it.dagSummary?.currentNodeKey ?? "",
                        "dagStatus": it.dagSummary?.currentNodeStatus ?? "",
                        "prdPending": it.prdReview?.summary?.pmReplied ?? -1,
                        "prdResolved": it.prdReview?.summary?.resolved ?? -1,
                        "feishuDocs": it.feishuDocs?.count ?? 0,
                        "localDocs": it.localDocs?.count ?? 0,
                        "healthCalls": it.sessionHealth?.toolCalls ?? 0,
                    ]
                }
                let signatureObject: [String: Any] = [
                    "activeClient": snapshot.activeClient ?? self.activeClient.rawValue,
                    "activityStatus": snapshot.activity.status,
                    "activity": activitySignature,
                    "receipts": receiptsSignature,
                    "drafts": draftsSignature,
                    "items": itemsSignature,
                    "usage": usageState,
                    "refreshStatus": snapshot.requirementRefresh.status,
                    "refreshAt": snapshot.requirementRefresh.lastSuccessAt ?? "",
                    "refreshBrief": snapshot.requirementRefresh.lastResult?.briefLine ?? "",
                    "feishuAt": snapshot.timestamps?.feishuVerifiedAt ?? "",
                    "localAt": snapshot.timestamps?.localUpdatedAt ?? "",
                ]
                let stateSignature = try JSONSerialization.data(withJSONObject: signatureObject, options: [.sortedKeys])
                if stateSignature != self.bridgeSignature || !wasAvailable { self.bridgeSignature = stateSignature; self.render() }
            } catch {
                self.bridgeAvailable = false; self.activityStatus = nil; self.activityThreads = []; self.activity = [:]
                self.notifyStatusChanged(); self.updateFooter()
                if allowBridgeRecovery {
                    self.showNotice("连接返回格式无法识别，可打开原会话。", warning: true)
                }
                self.render()
            }
        case .failure:
            let wasAvailable = self.bridgeAvailable; self.bridgeAvailable = false
            self.activityStatus = nil; self.activityThreads = []; self.activity = [:]
            self.notifyStatusChanged(); self.updateFooter()
            if allowBridgeRecovery {
                self.showNotice("进度可查看 · 客户端连接未就绪，可打开原会话继续。", warning: true)
            }
            if wasAvailable || (allowBridgeRecovery && !self.items.isEmpty) { self.render() }
        }
    }

    func showNotice(_ message: String, warning: Bool = false) {
        noticeText = message; notice.stringValue = message; notice.textColor = warning ? .systemOrange : .secondaryLabelColor; notice.isHidden = false
    }

    private func isActionableToday(_ item: Requirement, derived: DerivedRequirementState) -> Bool {
        if item.complete(workflow) || !item.inIteration { return false }
        let running = activity[item.threadId ?? ""]?.status == "running"
        return running || derived.actionable
    }

    private func sortItems(_ list: [Requirement], derivedMap: [String: DerivedRequirementState]) -> [Requirement] {
        list.sorted { a, b in
            let ar = activity[a.threadId ?? ""]?.status == "running", br = activity[b.threadId ?? ""]?.status == "running"
            if ar != br { return ar }
            let ad = derivedMap[a.id] ?? a.derivedState(workflow)
            let bd = derivedMap[b.id] ?? b.derivedState(workflow)
            if ad.actionable != bd.actionable { return ad.actionable }
            let ranks = ["testing": 0, "waiting": 1, "unverified": 2, "completed": 3]
            let ac = a.complete(workflow) ? "completed" : a.category ?? "unverified"
            let bc = b.complete(workflow) ? "completed" : b.category ?? "unverified"
            return (ranks[ac] ?? 4) < (ranks[bc] ?? 4)
        }
    }

    func render() {
        guard isViewLoaded else { return }
        if !isPanelVisible {
            pendingRender = true
            return
        }
        pendingRender = false
        let leftOffset = scroll.contentView.bounds.origin
        let rightOffset = rightScroll.contentView.bounds.origin
        document.arrangedSubviews.forEach { document.removeArrangedSubview($0); $0.removeFromSuperview() }
        rightDocument.arrangedSubviews.forEach { rightDocument.removeArrangedSubview($0); $0.removeFromSuperview() }
        iterationSelection.reconcile(items)
        if let version = iterationSelection.version { UserDefaults.standard.set(version, forKey: "selectedSOMIteration") }
        let versions = Set(items.flatMap(\.allVersions)).sorted().reversed()
        let choices = versions.map { version in ("SOM-\(version) · \(items.filter { $0.belongsToIteration(version) && $0.inIteration }.count) 项", version) } + [("全部迭代 · \(items.filter(\.inIteration).count) 项", "all")]
        if iterationPicker.itemTitles != choices.map({ $0.0 }) {
            iterationPicker.removeAllItems()
            for (title, version) in choices {
                iterationPicker.addItem(withTitle: title)
                iterationPicker.lastItem?.representedObject = version
            }
        }
        if iterationPicker.selectedItem?.representedObject as? String != iterationSelection.version,
           let selected = iterationPicker.itemArray.first(where: { $0.representedObject as? String == iterationSelection.version }) { iterationPicker.select(selected) }
        let versionItems = items.filter { iterationSelection.includes($0) }
        let scoped = versionItems.filter(\.inIteration)
        let removed = versionItems.filter { !$0.inIteration }
        let completed = scoped.filter { $0.complete(workflow) }.count
        let pending = scoped.filter { !$0.complete(workflow) }
        let derivedMap = Dictionary(uniqueKeysWithValues: versionItems.map { ($0.id, $0.derivedState(workflow)) })
        let workingSummary = currentWorkingSummary()
        updateWorkingPill(workingSummary)
        let workingInScopeCount = pending.filter { activity[$0.threadId ?? ""]?.status == "running" }.count
        let actionableCount = pending.filter { isActionableToday($0, derived: derivedMap[$0.id] ?? $0.derivedState(workflow)) }.count
        summary.stringValue = filter.selectedSegment == 2
            ? "\(removed.count) 项已移出"
            : workingSummary.isConnected
                ? "\(workingInScopeCount) 工作中 · \(completed) 已完成 · \(pending.count) 待推进"
                : "\(completed) 已完成 · \(pending.count) 待推进（\(actionableCount) 可继续）"
        summary.toolTip = workingSummary.isConnected
            ? "当前全局 \(workingSummary.totalWorkingCount) 个任务正在工作（\(workingSummary.breakdownText)）；本视图 \(completed) 已完成 · \(pending.count) 待推进（\(actionableCount) 可继续）"
            : "\(completed) 已完成 · \(pending.count) 待推进（\(actionableCount) 可继续）"

        let detail = selectedID.flatMap { id in items.first { $0.id == id } }
        headingTitle.stringValue = "迭代工作台"
        rightTabSwitcher.selectedSegment = rightMode.rawValue
        let currentVersionKey = iterationSelection.version ?? "all"
        let currentVersionLabel = (currentVersionKey == "all" || currentVersionKey.isEmpty) ? "全部迭代" : "SOM-\(currentVersionKey)"
        switch rightMode {
        case .releaseOverview:
            rightPaneMeta.stringValue = "\(currentVersionLabel) 发版汇总"
        case .detail:
            rightPaneMeta.stringValue = detail.map { "\($0.iterationDisplayLabel) · #\($0.id)" } ?? "从左侧点击任意需求查看详情"
        case .schedule:
            rightPaneMeta.stringValue = resolvedScheduleVersion().map { "SOM-\($0) 人天排期" } ?? "请选择具体迭代"
        }

        testTokenSummary = tokenStore.readSummary()
        updateTestTokenUI()
        if !updatingLane {
            qingzhouLaneSummary = laneStore.readSummary()
            updateQingzhouLaneUI()
        }
        clientSwitcher.selectedSegment = activeClient.segmentIndex
        let currentClientStatus = clientStatuses.first { $0.id == activeClient.rawValue }
        clientSwitcher.toolTip = currentClientStatus.map { "\($0.name)：\($0.detail)" } ?? "切换默认接入客户端（新建会话默认使用所选客户端，已有需求保留原绑定）"

        // 1. Always render Left Pane (Work Tasks Stream)
        activeDocument = document
        if let workingCard = workingOverviewCard(workingSummary) { addDocumentView(workingCard) }
        if let summaryBar = refreshSummaryCard() { addDocumentView(summaryBar) }
        let query = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if filter.selectedSegment == 0 {
            renderPendingList(pending, derivedMap: derivedMap, query: query)
        } else {
            let pool = filter.selectedSegment == 2 ? removed : scoped
            let visible = sortItems(pool.filter { $0.matches(query) }, derivedMap: derivedMap)
            for item in visible { addDocumentView(card(item, derived: derivedMap[item.id])) }
            if visible.isEmpty {
                let empty = stack([
                    stack([symbol("tray", color: PanelStyle.blue, size: 24), spacer()], horizontal: true),
                    text(items.isEmpty ? "暂无需求记录" : "没有匹配的需求", size: 14, weight: .medium),
                    text(items.isEmpty ? "点击顶部“刷新需求”，读取本轮迭代。" : "试试其他关键词，或切换到“全部”。", size: 12, color: .secondaryLabelColor, lines: 0),
                ], spacing: 10)
                fillWidth(empty); addDocumentView(FrostedSurface(empty, inset: 20))
            }
        }

        // 2. Render Right Pane (Release Overview / Requirement Detail / Auto Schedule)
        activeDocument = rightDocument
        switch rightMode {
        case .releaseOverview:
            if bridgeAvailable && !loadingReleaseSummary && loadedReleaseVersion != currentVersionKey {
                loadReleaseSummary(silent: true)
            }
            renderReleaseOverview()
        case .detail:
            if let item = detail {
                renderDetail(item)
            } else {
                renderEmptyDetailPlaceholder(pending: pending, derivedMap: derivedMap)
            }
        case .schedule:
            renderScheduleView()
        }
        activeDocument = document

        updateFooter()
        rootPanelView?.syncWidth()
        view.layoutSubtreeIfNeeded()
        scroll.contentView.scroll(to: NSPoint(x: 0, y: min(leftOffset.y, max(0, document.frame.height - scroll.contentView.bounds.height))))
        scroll.reflectScrolledClipView(scroll.contentView)
        rightScroll.contentView.scroll(to: NSPoint(x: 0, y: min(rightOffset.y, max(0, rightDocument.frame.height - rightScroll.contentView.bounds.height))))
        rightScroll.reflectScrolledClipView(rightScroll.contentView)
        preferredContentSize = PanelStyle.size
        onLayoutChanged?()
    }

    private func workingOverviewCard(_ summary: WorkingSummary) -> NSView? {
        guard summary.isConnected && summary.totalWorkingCount > 0 else { return nil }

        var headerViews: [NSView] = [
            symbol("bolt.circle.fill", color: PanelStyle.blue, size: 16),
            text("正在工作 · \(summary.totalWorkingCount) 个任务", size: 13, weight: .semibold, color: PanelStyle.blue),
        ]
        for (client, count) in summary.clientCounts {
            headerViews.append(ColorBadge("\(client.shortLabel) \(count)", color: clientColor(client), size: 9))
        }
        headerViews.append(spacer())
        let toggle = ActionButton(workingCardExpanded ? "收起 ↑" : "展开 ↓") { [weak self] in
            self?.workingCardExpanded.toggle()
            self?.render()
        }
        toggle.isBordered = false
        toggle.contentTintColor = PanelStyle.blue
        toggle.font = .systemFont(ofSize: 10, weight: .medium)
        headerViews.append(toggle)

        let body = stack([stack(headerViews, horizontal: true, spacing: 6)], spacing: 7)
        let sub = text(summary.breakdownText, size: 10, color: .secondaryLabelColor, lines: 0)
        body.addArrangedSubview(sub)

        if workingCardExpanded {
            let separator = NSBox(); separator.boxType = .separator
            body.addArrangedSubview(separator)

            for item in summary.runningRequirementsAll {
                let thread = activity[item.threadId ?? ""]
                let client = thread?.client.flatMap(ClientID.init(rawValue:)) ?? item.boundClient ?? .codex
                let isOtherIter = !iterationSelection.includes(item)
                let dot = text("●", size: 9, weight: .bold, color: PanelStyle.blue)
                dot.setContentHuggingPriority(.required, for: .horizontal)
                let titleLabel = text(item.title, size: 11, weight: .medium, color: PanelStyle.ink)
                titleLabel.toolTip = "\(item.title)（\(item.iterationDisplayLabel)）"
                var rowViews: [NSView] = [
                    dot,
                    ColorBadge(client.shortLabel, color: clientColor(client), size: 9),
                    titleLabel,
                    spacer(),
                ]
                if isOtherIter {
                    rowViews.append(ColorBadge(item.iterationDisplayLabel, color: .secondaryLabelColor, size: 9))
                }
                let inspect = ActionButton("详情") { [weak self] in
                    self?.selectRequirementForDetail(item.id)
                }
                inspect.isBordered = false
                inspect.contentTintColor = PanelStyle.blue
                inspect.font = .systemFont(ofSize: 10, weight: .medium)
                let open = ActionButton("原会话 ↗") { [weak self] in
                    guard let self else { return }
                    let resolvedTitle = self.resolvedThreadTitle(id: item.threadId, fallback: item.threadTitle ?? item.title)
                    self.openThread(item.threadId, client: client, title: resolvedTitle)
                }
                open.isBordered = false
                open.contentTintColor = clientColor(client)
                open.font = .systemFont(ofSize: 10, weight: .medium)
                rowViews.append(inspect)
                rowViews.append(open)
                body.addArrangedSubview(stack(rowViews, horizontal: true, spacing: 5))
            }

            for thread in summary.runningUnlinkedThreads {
                let client = thread.client.flatMap(ClientID.init(rawValue:)) ?? .codex
                let displayTitle = (thread.title?.isEmpty == false) ? thread.title! : "\(client.displayName) 活跃会话"
                let dot = text("●", size: 9, weight: .bold, color: PanelStyle.teal)
                dot.setContentHuggingPriority(.required, for: .horizontal)
                let titleLabel = text(displayTitle, size: 11, weight: .medium, color: PanelStyle.ink)
                titleLabel.toolTip = "\(displayTitle)（\(client.displayName) · 未关联工作台需求）"
                let open = ActionButton("打开 ↗") { [weak self] in
                    self?.openThread(thread.threadId, client: client, title: displayTitle)
                }
                open.isBordered = false
                open.contentTintColor = clientColor(client)
                open.font = .systemFont(ofSize: 10, weight: .medium)
                let rowViews: [NSView] = [
                    dot,
                    ColorBadge(client.shortLabel, color: clientColor(client), size: 9),
                    titleLabel,
                    spacer(),
                    ColorBadge("未关联", color: .secondaryLabelColor, size: 9),
                    open,
                ]
                body.addArrangedSubview(stack(rowViews, horizontal: true, spacing: 5))
            }
        }

        fillWidth(body)
        return FrostedSurface(body, accent: PanelStyle.blue, inset: 11, prominent: true)
    }

    private func renderPendingList(_ pending: [Requirement], derivedMap: [String: DerivedRequirementState], query: String) {
        if pending.isEmpty {
            let empty = stack([
                stack([symbol(items.isEmpty ? "tray" : "checkmark.seal.fill", color: items.isEmpty ? PanelStyle.blue : PanelStyle.teal, size: 24), spacer()], horizontal: true),
                text(items.isEmpty ? "暂无需求记录" : "本迭代待推进需求已清零", size: 14, weight: .medium),
                text(items.isEmpty ? "点击下方“刷新需求”，读取本轮迭代。" : "可切换到“全部”查看已完成记录。", size: 12, color: .secondaryLabelColor, lines: 0),
            ], spacing: 10)
            fillWidth(empty); addDocumentView(FrostedSurface(empty, inset: 20))
            return
        }

        let isRunning: (Requirement) -> Bool = { self.activity[$0.threadId ?? ""]?.status == "running" }
        let workingItems = pending.filter(isRunning)
        let readyItems = pending.filter { !isRunning($0) && (derivedMap[$0.id] ?? $0.derivedState(workflow)).actionable }
        var groupedByBlocker: [BlockerKind: [Requirement]] = [:]
        for kind in BlockerKind.blockerGroups { groupedByBlocker[kind] = [] }
        for item in pending {
            if isRunning(item) { continue }
            let derived = derivedMap[item.id] ?? item.derivedState(workflow)
            if !derived.actionable, BlockerKind.blockerGroups.contains(derived.blockerKind) {
                groupedByBlocker[derived.blockerKind, default: []].append(item)
            }
        }

        // Auto-reset if the selected blocker chip became empty after switching iteration/data.
        switch blockerFilter {
        case .all: break
        case .working: if workingItems.isEmpty { blockerFilter = .all }
        case .ready: if readyItems.isEmpty { blockerFilter = .all }
        case .kind(let kind): if (groupedByBlocker[kind] ?? []).isEmpty { blockerFilter = .all }
        }

        addDocumentView(blockerFilterBar(total: pending.count, workingCount: workingItems.count, readyCount: readyItems.count, blockerCounts: groupedByBlocker.mapValues(\.count)))

        let matchesFilter: (Requirement) -> Bool = { item in
            guard item.matches(query) else { return false }
            let derived = derivedMap[item.id] ?? item.derivedState(self.workflow)
            let running = isRunning(item)
            switch self.blockerFilter {
            case .all: return true
            case .working: return running
            case .ready: return !running && derived.actionable
            case .kind(let kind): return !running && !derived.actionable && derived.blockerKind == kind
            }
        }

        if blockerFilter == .all && query.isEmpty {
            let sortedWorking = sortItems(workingItems, derivedMap: derivedMap)
            if !sortedWorking.isEmpty {
                addDocumentView(groupHeader("正在工作", icon: "bolt.circle.fill", color: PanelStyle.blue, count: sortedWorking.count))
                for item in sortedWorking { addDocumentView(card(item, derived: derivedMap[item.id])) }
            }
            let sortedReady = sortItems(readyItems, derivedMap: derivedMap)
            if !sortedReady.isEmpty {
                addDocumentView(groupHeader("今天可继续", icon: blockerIcon(.ready), color: PanelStyle.teal, count: sortedReady.count))
                for item in sortedReady { addDocumentView(card(item, derived: derivedMap[item.id])) }
            }
            for kind in BlockerKind.blockerGroups {
                let list = sortItems(groupedByBlocker[kind] ?? [], derivedMap: derivedMap)
                guard !list.isEmpty else { continue }
                addDocumentView(groupHeader(kind.label, icon: blockerIcon(kind), color: blockerColor(kind), count: list.count))
                for item in list { addDocumentView(card(item, derived: derivedMap[item.id])) }
            }
            return
        }

        let visible = sortItems(pending.filter(matchesFilter), derivedMap: derivedMap)
        for item in visible { addDocumentView(card(item, derived: derivedMap[item.id])) }
        if visible.isEmpty {
            let reset = ActionButton("显示全部待推进") { [weak self] in
                self?.blockerFilter = .all; self?.search.stringValue = ""; self?.render()
            }
            reset.accent(PanelStyle.blue)
            let empty = stack([
                stack([symbol("line.3.horizontal.decrease.circle", color: PanelStyle.blue, size: 22), spacer()], horizontal: true),
                text("当前筛选下没有待推进需求", size: 13, weight: .medium),
                text("可清空搜索关键词，或切回“全部待推进”。", size: 11, color: .secondaryLabelColor, lines: 0),
                stack([reset, spacer()], horizontal: true),
            ], spacing: 8)
            fillWidth(empty); addDocumentView(FrostedSurface(empty, inset: 16))
        }
    }

    private func groupHeader(_ title: String, icon: String, color: NSColor, count: Int) -> NSView {
        let badge = ColorBadge("\(count) 项", color: color, size: 10)
        return stack([symbol(icon, color: color, size: 14), text(title, size: 12, weight: .semibold, color: PanelStyle.ink), badge, spacer()], horizontal: true, spacing: 6)
    }

    private func blockerFilterBar(total: Int, workingCount: Int, readyCount: Int, blockerCounts: [BlockerKind: Int]) -> NSView {
        func makeChip(_ title: String, target: BlockerFilter, color: NSColor, count: Int, forceShow: Bool = true) -> ActionButton? {
            if !forceShow && count == 0 { return nil }
            let selected = blockerFilter == target
            let button = ActionButton("\(title) \(count)") { [weak self] in
                guard let self else { return }
                if self.blockerFilter == target && target != .all {
                    self.blockerFilter = .all
                } else {
                    self.blockerFilter = target
                }
                self.scroll.contentView.scroll(to: .zero)
                self.render()
            }
            button.chip(color, selected: selected)
            button.isEnabled = count > 0 || target == .all
            button.setAccessibilityLabel("筛选 \(title)，共 \(count) 项")
            return button
        }

        let row1Views: [NSView] = [
            makeChip("全部", target: .all, color: PanelStyle.blue, count: total),
            makeChip("工作中", target: .working, color: PanelStyle.blue, count: workingCount),
            makeChip("可继续", target: .ready, color: PanelStyle.teal, count: readyCount),
            makeChip("等你确认", target: .kind(.confirm), color: blockerColor(.confirm), count: blockerCounts[.confirm] ?? 0),
        ].compactMap { $0 } + [spacer()]

        var row2Views: [NSView] = [
            makeChip("等前端", target: .kind(.frontend), color: blockerColor(.frontend), count: blockerCounts[.frontend] ?? 0),
            makeChip("等Token", target: .kind(.token), color: blockerColor(.token), count: blockerCounts[.token] ?? 0),
            makeChip("等QA", target: .kind(.qa), color: blockerColor(.qa), count: blockerCounts[.qa] ?? 0),
        ].compactMap { $0 }
        if let other = makeChip("其他", target: .kind(.other), color: blockerColor(.other), count: blockerCounts[.other] ?? 0, forceShow: false) {
            row2Views.append(other)
        }
        row2Views.append(spacer())

        let rows = stack([
            stack(row1Views, horizontal: true, spacing: 6),
            stack(row2Views, horizontal: true, spacing: 6),
        ], spacing: 6)
        fillWidth(rows)
        return FrostedSurface(rows, accent: PanelStyle.blue, inset: 10)
    }

    private func refreshSummaryCard() -> NSView? {
        let status = refreshSnapshot?.status
        let summary = effectiveRefreshSummary
        if status != "running" && status != "failed" && summary == nil { return nil }

        let isRunning = status == "running"
        let isFailed = status == "failed"
        let warnings = summary?.warningCount ?? 0
        let accentColor: NSColor = isRunning ? PanelStyle.blue : isFailed ? PanelStyle.red : warnings > 0 ? PanelStyle.amber : PanelStyle.teal
        let iconName = isRunning ? "arrow.triangle.2.circlepath" : isFailed ? "exclamationmark.triangle.fill" : warnings > 0 ? "exclamationmark.circle.fill" : "checkmark.circle.fill"
        let headerTitle = isRunning ? "正在同步飞书需求" : isFailed ? "最近同步失败" : "最近刷新 · \(compactTimestamp(effectiveFeishuVerifiedAt))"

        var headerViews: [NSView] = [
            symbol(iconName, color: accentColor, size: 14),
            text(headerTitle, size: 11, weight: .semibold, color: PanelStyle.ink),
        ]
        if warnings > 0 && !isRunning {
            headerViews.append(ColorBadge("\(warnings) 项未核实", color: PanelStyle.amber, size: 9))
        }
        headerViews.append(spacer())
        if summary != nil || isFailed {
            let toggle = ActionButton(refreshSummaryExpanded ? "收起 ↑" : "明细 ↓") { [weak self] in
                self?.refreshSummaryExpanded.toggle(); self?.render()
            }
            toggle.isBordered = false; toggle.contentTintColor = PanelStyle.blue
            toggle.font = .systemFont(ofSize: 10, weight: .medium)
            headerViews.append(toggle)
        }

        let briefText: String
        if isRunning {
            briefText = refreshSnapshot?.message ?? "正在读取 Chrome 中已筛选的飞书需求…"
        } else if isFailed {
            briefText = refreshSnapshot?.message ?? "刷新失败，已保留原进度记录。"
        } else {
            briefText = summary?.briefLine ?? "已完成核对"
        }

        let brief = text(briefText, size: 11, color: isFailed ? PanelStyle.red : .secondaryLabelColor, lines: refreshSummaryExpanded ? 0 : 2)
        brief.toolTip = briefText
        let body = stack([stack(headerViews, horizontal: true, spacing: 6), brief], spacing: 6)

        if refreshSummaryExpanded {
            if isFailed, let lastSummary = summary {
                body.addArrangedSubview(text("上次有效核验（\(compactTimestamp(effectiveFeishuVerifiedAt))）：\(lastSummary.briefLine)", size: 10, color: .secondaryLabelColor, lines: 0))
            }
            if let summary {
                var metaParts: [String] = []
                if let read = summary.read { metaParts.append("读取 \(read) 项") }
                if let grouped = summary.grouped, grouped > 0 { metaParts.append("沿用合并任务 \(grouped) 项") }
                if let versions = summary.versions, !versions.isEmpty { metaParts.append(versions.map { "SOM-\($0)" }.joined(separator: "、")) }
                if !metaParts.isEmpty {
                    body.addArrangedSubview(text(metaParts.joined(separator: " · "), size: 10, color: .secondaryLabelColor, lines: 0))
                }
                let lines = summary.highlightLines
                if lines.isEmpty {
                    body.addArrangedSubview(text("本次核对未发现新增、移出或 QA 节点变化。", size: 10, color: .secondaryLabelColor, lines: 0))
                } else {
                    for line in lines {
                        let color: NSColor = line.hasPrefix("QA 未核实") ? PanelStyle.amber : PanelStyle.ink
                        body.addArrangedSubview(text("• \(line)", size: 10, color: color, lines: 0))
                    }
                }
                if let qaWarnings = summary.qaWarnings, !qaWarnings.isEmpty {
                    for warning in qaWarnings.prefix(4) {
                        let name = warning.title ?? "#\(warning.id)"
                        let reason = warning.reason ?? "节点未核实，原进度已保留"
                        body.addArrangedSubview(text("  ⚠ \(name)：\(reason)", size: 10, color: PanelStyle.amber, lines: 0))
                    }
                }
            }
            body.addArrangedSubview(text("飞书核验：\(usageDate(effectiveFeishuVerifiedAt, time: true)) · 本地更新：\(usageDate(effectiveLocalUpdatedAt, time: true))", size: 10, color: .secondaryLabelColor, lines: 0))
        }

        fillWidth(body)
        return FrostedSurface(body, accent: accentColor, inset: 10)
    }

    func addDocumentView(_ view: NSView) {
        activeDocument.addArrangedSubview(view)
        view.widthAnchor.constraint(equalTo: activeDocument.widthAnchor).isActive = true
    }

    func selectRequirementForDetail(_ id: String) {
        selectedID = id
        rightMode = .detail
        rightScroll.contentView.scroll(to: .zero)
        render()
    }

    @objc func rightTabChanged() {
        let nextMode = RightPaneMode(rawValue: rightTabSwitcher.selectedSegment) ?? .releaseOverview
        switch nextMode {
        case .releaseOverview:
            openReleaseOverview()
        case .detail:
            rightMode = .detail
            rightScroll.contentView.scroll(to: .zero)
            render()
        case .schedule:
            openScheduleView()
        }
    }

    private func renderEmptyDetailPlaceholder(pending: [Requirement], derivedMap: [String: DerivedRequirementState]) {
        let picks = sortItems(pending, derivedMap: derivedMap).prefix(4)
        let body = stack([
            stack([symbol("sidebar.right", color: PanelStyle.blue, size: 22), text("从左侧选择一项需求", size: 15, weight: .semibold, color: PanelStyle.ink), spacer()], horizontal: true, spacing: 8),
            text("点击左侧任意任务卡片的「详情」，即可在此查看完整 14 步进度、OCR × Qoder 审查包、分支预检、上线清单与用量明细；左侧任务列表保持常驻方便随时切换。", size: 12, color: .secondaryLabelColor, lines: 0),
        ], spacing: 10)
        if !picks.isEmpty {
            body.addArrangedSubview(text("快速进入待推进需求：", size: 11, weight: .semibold, color: PanelStyle.ink))
            for item in picks {
                let derived = derivedMap[item.id] ?? item.derivedState(workflow)
                let btn = ActionButton("\(item.title)  ·  \(derived.focusStepName ?? derived.statusLabel) →") { [weak self] in
                    self?.selectRequirementForDetail(item.id)
                }
                btn.accent(PanelStyle.blue)
                btn.alignment = .left
                btn.lineBreakMode = .byTruncatingTail
                body.addArrangedSubview(btn)
            }
        }
        fillWidth(body)
        addDocumentView(FrostedSurface(body, accent: PanelStyle.blue, inset: 18, prominent: true))
    }

    func card(_ item: Requirement, derived precomputed: DerivedRequirementState? = nil) -> NSView {
        let derived = precomputed ?? item.derivedState(workflow)
        let complete = item.complete(workflow)
        let running = activity[item.threadId ?? ""]?.status == "running"
        let color: NSColor
        let badgeTitle: String
        if !item.inIteration {
            color = .secondaryLabelColor; badgeTitle = "已移出"
        } else if complete {
            color = PanelStyle.teal; badgeTitle = "已完成"
        } else if running {
            color = PanelStyle.blue; badgeTitle = "● 工作中"
        } else if derived.isBlocked {
            color = blockerColor(derived.blockerKind); badgeTitle = derived.blockerLabel ?? derived.statusLabel
        } else if item.threadId == nil {
            color = PanelStyle.blue; badgeTitle = "待创建会话"
        } else {
            color = PanelStyle.teal; badgeTitle = derived.statusLabel
        }
        let badge = ColorBadge(badgeTitle, color: color, maxWidth: 176)
        let identity = text("\(item.priority.map { $0 + "  ·  " } ?? "")\(item.identityLabel)", size: 10, color: .secondaryLabelColor)
        var rowViews: [NSView] = [identity]
        if let boundClient = item.boundClient {
            rowViews.append(ColorBadge(boundClient.shortLabel, color: clientColor(boundClient), size: 9))
        }
        let surfaceBadgeText = item.effectiveDeliveryMode == "backend"
            ? "纯后端"
            : "\(item.deliveryModeShortLabel)·\(item.surfacesCompactLabel)"
        let surfaceBadgeColor: NSColor = item.effectiveDeliveryMode == "frontend" ? PanelStyle.violet : (item.effectiveDeliveryMode == "backend" ? .secondaryLabelColor : PanelStyle.blue)
        rowViews.append(ColorBadge(surfaceBadgeText, color: surfaceBadgeColor, size: 9))
        if let pmRep = item.prdReview?.summary?.pmReplied, pmRep > 0 {
            rowViews.append(ColorBadge("PRD待确认 \(pmRep)", color: PanelStyle.amber, size: 9))
        } else if let unrep = item.prdReview?.summary?.unreplied, unrep > 0 {
            rowViews.append(ColorBadge("PRD待回复 \(unrep)", color: PanelStyle.red, size: 9))
        }
        if item.manualCompletion != nil {
            rowViews.append(ColorBadge("人工完结", color: PanelStyle.teal, size: 9))
        } else if item.hasReleaseConflict {
            rowViews.append(ColorBadge("DDL冲突", color: PanelStyle.red, size: 9))
        } else if item.needsDmsBadge(workflow) {
            rowViews.append(ColorBadge("需DMS", color: PanelStyle.amber, size: 9))
        } else if item.needsConfigBadge(workflow) {
            rowViews.append(ColorBadge("需核配置", color: PanelStyle.violet, size: 9))
        } else if item.isProdVerifyDue(workflow) {
            rowViews.append(ColorBadge("待线上复查", color: PanelStyle.amber, size: 9))
        } else if !complete && item.releaseMeta?.analysis?.mergedToProd == true {
            rowViews.append(ColorBadge("已合入prod", color: PanelStyle.teal, size: 9))
        } else if !complete && item.inIteration && !running {
            let stalled = item.stagnantDays(lastActivityAt: activity[item.threadId ?? ""]?.lastActivityAt)
            if stalled >= 2 {
                rowViews.append(ColorBadge("停滞\(stalled)天", color: PanelStyle.amber, size: 9))
            }
        }
        rowViews.append(spacer())
        rowViews.append(badge)
        let row = stack(rowViews, horizontal: true, spacing: 6)
        let title = text(item.title, size: 15, weight: .semibold, color: PanelStyle.ink, lines: 2)
        title.toolTip = item.title
        let dagProgressDone = (item.dagSummary?.total ?? 0) > 0 ? (item.dagSummary?.done ?? 0) : item.doneCount(workflow)
        let dagProgressTotal = (item.dagSummary?.total ?? 0) > 0 ? (item.dagSummary?.total ?? workflow.count) : workflow.count
        let stageText: String = {
            if let dag = item.dagSummary, dag.total > 0, let curName = dag.currentNodeName, !curName.isEmpty, item.inIteration, !complete {
                let stagePrefix = dag.currentNodeStage.map { "阶段 \($0) · " } ?? ""
                return "\(stagePrefix)\(curName)"
            }
            return stageDescription(item, derived: derived)
        }()
        let stage = text(stageText, size: 11, color: .secondaryLabelColor)
        stage.toolTip = stageText
        let progress = NSProgressIndicator(); progress.style = .bar; progress.isIndeterminate = false
        progress.minValue = 0; progress.maxValue = Double(max(1, dagProgressTotal)); progress.doubleValue = Double(dagProgressDone); progress.controlSize = .small
        progress.setAccessibilityLabel("\(item.title)：\(dagProgressDone)/\(dagProgressTotal)步已核对")
        let caption = text("\(dagProgressDone)/\(dagProgressTotal)", size: 10, weight: .medium, color: .secondaryLabelColor)
        caption.font = .monospacedDigitSystemFont(ofSize: 10, weight: .medium)
        let progressRow = stack([progress, caption], horizontal: true)
        let body = stack([row, title, stage], spacing: 9)
        if running, let thread = activity[item.threadId ?? ""] {
            let clientLabel = (thread.client.flatMap(ClientID.init(rawValue:)) ?? item.boundClient ?? activeClient).displayName
            let activeTime = thread.lastActivityAt.map { " · 活动 \(compactTimestamp($0))" } ?? ""
            let live = text("● \(clientLabel) 正在执行\(activeTime)", size: 11, weight: .medium, color: PanelStyle.blue)
            live.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
            body.addArrangedSubview(live)
        }
        body.addArrangedSubview(progressRow)
        body.addArrangedSubview(usageSummary(item))
        if !item.codeSummary.isEmpty {
            let code = text(item.codeSummary, size: 10, color: .secondaryLabelColor, lines: 3)
            code.font = .monospacedSystemFont(ofSize: 10, weight: .regular); code.toolTip = item.codeSummary; body.addArrangedSubview(code)
        }
        if let prepLine = item.releasePrepHeadline(workflow) {
            let prepColor: NSColor = item.hasReleaseConflict ? PanelStyle.red : (item.needsDmsBadge(workflow) || item.needsConfigBadge(workflow) ? PanelStyle.amber : PanelStyle.teal)
            let prepText = text("上线准备：\(prepLine)", size: 10, weight: .medium, color: prepColor, lines: 2)
            prepText.toolTip = prepLine
            body.addArrangedSubview(prepText)
        }
        if let preflight = preflights[item.id], !complete && item.inIteration {
            let pfColor = preflightColor(preflight.status)
            let pfText = text("分支预检 · \(preflightLabel(preflight.status))：\(preflight.summary)", size: 10, weight: .medium, color: pfColor, lines: 2)
            pfText.toolTip = preflight.summary
            body.addArrangedSubview(pfText)
        }
        if !complete && item.inIteration && !derived.nextAction.isEmpty {
            let notePrefix = derived.isBlocked ? "下一步：" : ""
            let noteValue = notePrefix + derived.nextAction
            let note = text(noteValue, size: 11, color: .secondaryLabelColor, lines: 2); note.toolTip = derived.nextAction
            body.addArrangedSubview(note)
        }
        let isSelected = (rightMode == .detail && selectedID == item.id)
        let detail = ActionButton(isSelected ? "查看中" : "详情") { [weak self] in self?.selectRequirementForDetail(item.id) }
        detail.isBordered = false; detail.contentTintColor = isSelected ? PanelStyle.teal : PanelStyle.blue
        detail.setAccessibilityLabel("查看 \(item.title) 详情")
        let controls = actionRow(item, prefix: [detail, spacer()])
        body.addArrangedSubview(controls)
        fillWidth(body)
        return FrostedSurface(body, accent: color, prominent: true, selected: isSelected)
    }

    func stageDescription(_ item: Requirement, derived: DerivedRequirementState? = nil) -> String {
        let state = derived ?? item.derivedState(workflow)
        if !item.inIteration { return state.stage }
        if item.threadId == nil {
            let draftClient = drafts[item.id]?.client.flatMap(ClientID.init(rawValue:)) ?? activeClient
            if ["prepared", "waiting"].contains(drafts[item.id]?.status ?? "") {
                return draftClient == .codex
                    ? "Codex 草稿待发送 · 选择项目后手动发送，随后自动绑定"
                    : "\(draftClient.displayName) 草稿待发送 · 粘贴发送后自动绑定"
            }
            if drafts[item.id]?.status == "conflict" { return "检测到多个匹配会话，需核对关联" }
        }
        return state.stage
    }

    func actionRow(_ item: Requirement, prefix: [NSView] = []) -> NSStackView {
        let client = item.effectiveClient(default: activeClient)
        if !item.inIteration {
            let resolvedTitle = resolvedThreadTitle(id: item.threadId, fallback: item.threadTitle ?? item.title)
            let open = ActionButton("原会话 ↗") { [weak self] in self?.openThread(item.threadId, client: client, title: resolvedTitle) }
            open.isEnabled = item.threadId != nil
            open.toolTip = client.supportsDeepLinkThread
                ? "在 Codex 直接打开原会话"
                : (client == .antigravity ? "切到 Antigravity 并自动定位原会话「\(resolvedTitle)」" : "切到 \(client.displayName) 并复制原会话名「\(resolvedTitle)」")
            let excluded = ActionButton("已移出迭代") {}; excluded.isEnabled = false
            return stack(prefix + (item.threadId == nil ? [] : [open]) + [excluded], horizontal: true)
        }
        if item.threadId == nil && !item.complete(workflow) && item.closedAt == nil {
            let pending = ["prepared", "waiting", "conflict"].contains(drafts[item.id]?.status ?? "")
            let draftClient = drafts[item.id]?.client.flatMap(ClientID.init(rawValue:)) ?? activeClient
            var controls = prefix
            if pending {
                let cancel = ActionButton("取消待关联") { [weak self] in self?.cancelDraft(item) }
                cancel.toolTip = "仅取消工作台关联记录，保留客户端输入框内容"
                controls.append(cancel)
            }
            let create = ActionButton(preparingDrafts.contains(item.id) ? "准备中…" : pending ? "打开草稿 ↗" : "创建会话") { [weak self] in self?.createDraft(item) }
            create.accent(clientColor(draftClient), primary: true)
            create.isEnabled = !preparingDrafts.contains(item.id)
            create.setAccessibilityLabel("\(pending ? "打开草稿" : "创建会话") \(item.title)")
            create.toolTip = draftClient == .codex
                ? "在 Codex 打开新会话草稿并预填指令；手动发送后自动绑定并重命名"
                : "复制指令并打开 \(draftClient.displayName)；新建会话粘贴发送后，工作台自动扫描绑定"
            return stack(controls + [create], horizontal: true)
        }
        let resolvedTitle = resolvedThreadTitle(id: item.threadId, fallback: item.threadTitle ?? item.title)
        let open = ActionButton("原会话 ↗") { [weak self] in self?.openThread(item.threadId, client: client, title: resolvedTitle) }
        open.accent(clientColor(client))
        open.isEnabled = item.threadId != nil; open.setAccessibilityLabel("在 \(client.displayName) 打开 \(item.title) 原会话")
        open.toolTip = client.supportsDeepLinkThread
            ? "在 Codex 直接打开原会话"
            : (client == .antigravity ? "切到 Antigravity 并自动定位原会话「\(resolvedTitle)」" : "切到 \(client.displayName) 并复制原会话名「\(resolvedTitle)」（⌘V 搜索定位）")
        let status = receipts[item.id] ?? nil
        let running = activity[item.threadId ?? ""]?.status == "running"
        let blocked = client.supportsDirectContinue && ["sending", "unknown"].contains(status?.status ?? "")
        let checking = continuingCheck.contains(item.id)
        let label = item.complete(workflow) ? "已完成" : checking ? "预检中…" : sending.contains(item.id) ? "发送中…" : running ? "执行中" : blocked ? "待核对" : "继续"
        let resume = ActionButton(label) { [weak self] in self?.continueItem(item) }
        resume.accent(clientColor(client), primary: true)
        resume.setAccessibilityLabel("继续 \(item.title)")
        let canContinue = client.supportsDirectContinue ? bridgeAvailable : true
        resume.isEnabled = !item.complete(workflow) && item.closedAt == nil && item.threadId != nil && canContinue && !running && !blocked && !sending.contains(item.id) && !checking
        resume.toolTip = item.complete(workflow) ? "已完成，无需继续"
            : (!canContinue ? "Codex 客户端连接未就绪，可打开原会话"
            : blocked ? "上次发送结果需先在原会话核对"
            : (client.supportsDirectContinue ? "先核对项目目录与分支，再向 Codex 原会话发送继续指令" : "先核对项目目录与分支，再复制继续指令并打开 \(client.displayName)"))
        return stack(prefix + [open, resume], horizontal: true)
    }

    func renderDetail(_ item: Requirement) {
        let derived = item.derivedState(workflow)
        if initializedDetailID != item.id {
            initializedDetailID = item.id
            expandedSteps = Set(workflow.filter { ["running", "waiting"].contains(item.steps?[$0.key]?.status ?? "") }.map(\.key))
            expandedRepos = []
            if item.inIteration && !item.complete(workflow) && bridgeAvailable && preflights[item.id] == nil && !preflighting.contains(item.id) {
                runPreflight(for: item, silent: true)
            }
        }
        let complete = item.complete(workflow)
        let tint: NSColor = !item.inIteration ? .secondaryLabelColor : complete ? PanelStyle.teal : derived.isBlocked ? blockerColor(derived.blockerKind) : PanelStyle.blue
        let badgeTitle = !item.inIteration ? "已移出" : complete ? "已完成" : derived.isBlocked ? (derived.blockerLabel ?? derived.statusLabel) : derived.statusLabel
        let status = ColorBadge(badgeTitle, color: tint, size: 11, maxWidth: 320)
        var topViews: [NSView] = [ColorBadge(item.priority ?? "需求", color: PanelStyle.violet)]
        if let boundClient = item.boundClient {
            topViews.append(ColorBadge(boundClient.displayName, color: clientColor(boundClient), size: 10))
        }
        topViews.append(spacer())
        topViews.append(status)
        let top = stack(topViews, horizontal: true, spacing: 6)
        let title = text(item.title, size: 18, weight: .semibold, color: PanelStyle.ink, lines: 0)
        let detailProgressDone = (item.dagSummary?.total ?? 0) > 0 ? (item.dagSummary?.done ?? 0) : item.doneCount(workflow)
        let detailProgressTotal = (item.dagSummary?.total ?? 0) > 0 ? (item.dagSummary?.total ?? workflow.count) : workflow.count
        let detailStageText: String = {
            if let dag = item.dagSummary, dag.total > 0, let curName = dag.currentNodeName, !curName.isEmpty, item.inIteration, !complete {
                let stagePrefix = dag.currentNodeStage.map { "阶段 \($0) · " } ?? ""
                return "\(stagePrefix)\(curName)"
            }
            return stageDescription(item, derived: derived)
        }()
        let stage = text(detailStageText, size: 12, color: .secondaryLabelColor, lines: 0)
        let progress = NSProgressIndicator(); progress.style = .bar; progress.isIndeterminate = false
        progress.minValue = 0; progress.maxValue = Double(max(1, detailProgressTotal)); progress.doubleValue = Double(detailProgressDone); progress.controlSize = .small
        progress.setAccessibilityLabel("\(detailProgressDone)/\(detailProgressTotal) 步已核对")
        let progressRow = stack([progress, text("\(detailProgressDone)/\(detailProgressTotal)", size: 12, weight: .medium, color: PanelStyle.blue)], horizontal: true)
        let hero = stack([top, title, stage, progressRow], spacing: 10)
        if item.inIteration {
            hero.addArrangedSubview(deliveryProfileBar(for: item))
        }
        if item.exemptCount(workflow) > 0 { hero.addArrangedSubview(text("含 \(item.exemptCount(workflow)) 步历史免补跑，依据可展开查看", size: 11, color: .secondaryLabelColor)) }
        if !derived.staleFields.isEmpty {
            hero.addArrangedSubview(text("已按当前步骤与阻塞状态自动校正过期摘要文案", size: 10, color: .secondaryLabelColor))
        }
        if let state = activity[item.threadId ?? ""] {
            let clientLabel = (state.client.flatMap(ClientID.init(rawValue:)) ?? item.boundClient ?? activeClient).displayName
            hero.addArrangedSubview(text(state.status == "running" ? "● \(clientLabel) 原会话正在执行" : state.label ?? "运行状态待确认", size: 12, color: statusColor(state.status)))
        }
        hero.addArrangedSubview(usageSummary(item))
        if let mc = item.manualCompletion {
            let reason = (mc.reason?.isEmpty == false) ? mc.reason! : "人工一键完结"
            let undoBtn = ActionButton("撤销完成") { [weak self] in self?.reopenManuallyCompleted(item) }
            undoBtn.chip(PanelStyle.amber, selected: false)
            undoBtn.toolTip = "恢复为完结前的真实进度与待推进状态"
            let mcRow = stack([
                symbol("checkmark.seal.fill", color: PanelStyle.teal, size: 13),
                text("人工一键完结（\(reason)）", size: 11, weight: .medium, color: PanelStyle.teal, lines: 0),
                spacer(),
                undoBtn,
            ], horizontal: true, spacing: 6)
            hero.addArrangedSubview(mcRow)
        }
        let copy = ActionButton("复制继续指令") { [weak self] in self?.copyPrompt(item) }
        copy.isBordered = false; copy.contentTintColor = .secondaryLabelColor
        var heroPrefix: [NSView] = []
        if item.threadId != nil && item.inIteration { heroPrefix.append(copy) }
        if !complete && item.inIteration {
            let manualDone = ActionButton("一键完成") { [weak self] in self?.promptManualComplete(item) }
            manualDone.isBordered = false; manualDone.contentTintColor = PanelStyle.teal
            manualDone.toolTip = "将该需求在本地标记为已完结（保留原步骤真实记录，可随时撤销）"
            heroPrefix.append(manualDone)
        }
        let ownerParts = [
            item.effectivePmName.map { "产品：\($0)" },
            (item.qaOwner?.isEmpty == false) ? "QA：\(item.qaOwner!)" : nil,
        ].compactMap { $0 }
        var metaQuickViews: [NSView] = []
        if !ownerParts.isEmpty {
            metaQuickViews.append(text(ownerParts.joined(separator: " · "), size: 11, color: .secondaryLabelColor))
        }
        if let prdUrl = item.effectivePrdUrl, let url = URL(string: prdUrl) {
            let btn = ActionButton("PRD ↗") { NSWorkspace.shared.open(url) }
            btn.isBordered = false; btn.contentTintColor = PanelStyle.blue; btn.font = .systemFont(ofSize: 11, weight: .medium)
            metaQuickViews.append(btn)
        }
        if let minUrl = item.minutesUrl, !minUrl.isEmpty, !minUrl.contains("project.feishu.cn/"), let url = URL(string: minUrl) {
            let btn = ActionButton("妙记 ↗") { NSWorkspace.shared.open(url) }
            btn.isBordered = false; btn.contentTintColor = PanelStyle.teal; btn.font = .systemFont(ofSize: 11, weight: .medium)
            metaQuickViews.append(btn)
        }
        let openQoderBtn = ActionButton(item.boundClient == .qoder ? "Qoder 会话 ↗" : "打开 Qoder ↗") { [weak self] in
            self?.openQoderSession(for: item)
        }
        openQoderBtn.isBordered = false; openQoderBtn.contentTintColor = PanelStyle.violet; openQoderBtn.font = .systemFont(ofSize: 11, weight: .semibold)
        openQoderBtn.toolTip = "直连已绑定的 Qoder 桌面端原会话（不会新建重复会话）"
        metaQuickViews.append(openQoderBtn)

        let copyBindBtn = ActionButton("绑定口令") { [weak self] in
            let phrase = "绑定工作台 #\(item.id)（无需回复，已将本 Qoder 会话绑定到「\(item.title)」）"
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(phrase, forType: .string)
            self?.showNotice("已复制 #\(item.id) 绑定口令：粘贴发进任意 Qoder 会话即可自动锁定绑定。")
        }
        copyBindBtn.isBordered = false; copyBindBtn.contentTintColor = .secondaryLabelColor; copyBindBtn.font = .systemFont(ofSize: 11, weight: .medium)
        copyBindBtn.toolTip = "复制绑定口令粘贴发进任意 Qoder 会话，刷新即自动绑定"
        metaQuickViews.append(copyBindBtn)

        let copyStdTitleBtn = ActionButton("复制标题") { [weak self] in
            let stdTitle = "\(item.title)（#\(item.id)）"
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(stdTitle, forType: .string)
            self?.showNotice("已复制标准标题：\(stdTitle)")
        }
        copyStdTitleBtn.isBordered = false; copyStdTitleBtn.contentTintColor = .secondaryLabelColor; copyStdTitleBtn.font = .systemFont(ofSize: 11, weight: .medium)
        metaQuickViews.append(copyStdTitleBtn)

        if let sh = item.sessionHealth, let calls = sh.toolCalls, calls > 0, (sh.level == "high" || sh.level == "warn") {
            let compactBtn = ActionButton("⚠ 会话\(calls)次·复制/compact") { [weak self] in
                let cmd = "/compact 保留需求 #\(item.id)（\(item.title)）的契约目录、分支名、已完成步骤和下一步目标，压缩历史源码阅读与调试日志"
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(cmd, forType: .string)
                self?.showNotice("已复制 /compact 压缩指令：粘贴到 Qoder 发送即可立省后续 60%+ Token。")
            }
            compactBtn.isBordered = false
            compactBtn.contentTintColor = sh.level == "high" ? PanelStyle.red : PanelStyle.amber
            compactBtn.font = .systemFont(ofSize: 11, weight: .semibold)
            compactBtn.toolTip = sh.advice ?? "建议在 Qoder 敲 /compact 压缩上下文再续推"
            metaQuickViews.append(compactBtn)
        }

        if !metaQuickViews.isEmpty {
            metaQuickViews.append(spacer())
            hero.addArrangedSubview(stack(metaQuickViews, horizontal: true, spacing: 8))
        }
        heroPrefix.append(spacer())
        hero.addArrangedSubview(actionRow(item, prefix: heroPrefix))
        fillWidth(hero); addDocumentView(FrostedSurface(hero, accent: tint, inset: 16, prominent: true))

        if !derived.nextAction.isEmpty && item.inIteration {
            let nextColor = derived.isBlocked ? blockerColor(derived.blockerKind) : PanelStyle.teal
            let focusStep = derived.focusStepKey.flatMap { key in workflow.first { $0.key == key } }
            var nextHeaderViews: [NSView] = [sectionHeading("下一步", icon: "arrow.turn.down.right", color: nextColor), spacer()]
            if let tierLabel = focusStep?.tierShortLabel {
                let tierBadge = ColorBadge(tierLabel, color: tierColor(focusStep?.tier), size: 9)
                tierBadge.toolTip = "\(focusStep?.tierLabel ?? tierLabel) · \(focusStep?.reference ?? "")"
                nextHeaderViews.append(tierBadge)
            }
            if derived.isBlocked, let blockerLabel = derived.blockerLabel {
                nextHeaderViews.append(ColorBadge(blockerLabel, color: nextColor, size: 10))
            }
            let body = stack([stack(nextHeaderViews, horizontal: true, spacing: 6), text(derived.nextAction, size: 13, color: PanelStyle.ink, lines: 0)], spacing: 8)
            if let gate = focusStep?.verificationGate, !gate.isEmpty {
                body.addArrangedSubview(text("验收门禁：\(gate)", size: 10, color: .secondaryLabelColor, lines: 0))
            }
            if let reason = derived.blockerReason, !reason.isEmpty, reason != derived.nextAction {
                body.addArrangedSubview(text("阻塞说明：\(reason)", size: 11, color: nextColor, lines: 0))
            }
            if derived.focusStepKey == "review" {
                let busy = preparingReview.contains(item.id)
                let quickOcr = ActionButton(busy ? "生成 OCR 审查包中…" : "准备 OCR × Qoder 审查包") { [weak self] in
                    self?.prepareOcrReview(for: item)
                }
                quickOcr.accent(PanelStyle.violet, primary: true)
                quickOcr.isEnabled = !busy
                body.addArrangedSubview(stack([quickOcr, spacer()], horizontal: true, spacing: 8))
            }
            fillWidth(body); addDocumentView(FrostedSurface(body, accent: nextColor))
        }
        if let members = item.members, !members.isEmpty {
            addDocumentView(sectionHeading("包含 \(members.count) 项需求", icon: "square.stack.3d.up", color: PanelStyle.blue))
            for (index, member) in members.enumerated() {
                let link = linkButton("\(index+1). \(member.title) ↗", target: member.url)
                link.toolTip = "#\(member.id) · \(member.title)"
                link.setAccessibilityLabel("打开子需求 \(member.title) #\(member.id)")
                addDocumentView(link)
            }
        }

        renderDagPipelineSection(item)
        renderDocsCenterSection(item)
        renderPrdReviewSection(item)
        renderReleaseSection(item)
        renderCodeAndPreflightSection(item)

        let usageExpanded = expandedUsage.contains(item.id)
        let usageToggle = ActionButton(usageExpanded ? "收起明细" : "展开明细") { [weak self] in
            guard let self else { return }
            if self.expandedUsage.contains(item.id) { self.expandedUsage.remove(item.id) } else { self.expandedUsage.insert(item.id) }
            self.render()
        }
        usageToggle.isBordered = false; usageToggle.contentTintColor = PanelStyle.blue
        usageToggle.setAccessibilityLabel("\(usageExpanded ? "收起" : "展开")Token 与费用明细")
        addDocumentView(stack([sectionHeading("用量与费用", icon: "chart.bar", color: PanelStyle.violet), spacer(), usageToggle], horizontal: true))
        if usageExpanded { renderUsageDetail(item) }

        let allExpanded = expandedSteps.count == workflow.count
        let expand = ActionButton(allExpanded ? "收起全部" : "展开全部") { [weak self] in
            guard let self else { return }
            self.expandedSteps = allExpanded ? [] : Set(self.workflow.map(\.key)); self.render()
        }
        expand.isBordered = false; expand.contentTintColor = PanelStyle.blue
        addDocumentView(stack([sectionHeading("\(workflow.count) 步交付流程", icon: "list.bullet.clipboard", color: PanelStyle.teal), spacer(), expand], horizontal: true))
        let labels = ["exempt": "免补跑", "done": "已完成", "running": "执行中", "waiting": "等待就绪", "pending": "待执行", "unknown": "待核对"]
        let steps = stack(spacing: 12)
        for (index, step) in workflow.enumerated() {
            let record = item.steps?[step.key], state = record?.status ?? "unknown"
            let expanded = expandedSteps.contains(step.key), tint = statusColor(state)
            let toggle = ActionButton(step.name) { [weak self] in
                guard let self else { return }
                if self.expandedSteps.contains(step.key) { self.expandedSteps.remove(step.key) } else { self.expandedSteps.insert(step.key) }
                self.render()
            }
            toggle.isBordered = false; toggle.alignment = .left; toggle.font = .systemFont(ofSize: 12, weight: .medium)
            toggle.setContentHuggingPriority(.defaultLow, for: .horizontal)
            toggle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            toggle.setAccessibilityLabel("\(expanded ? "收起" : "展开")第\(index+1)步 \(step.name)依据")
            let badge = ColorBadge(labels[state] ?? "待核对", color: tint)
            badge.widthAnchor.constraint(equalToConstant: 64).isActive = true
            let number = ColorBadge(String(format: "%02d", index+1), color: tint)
            number.widthAnchor.constraint(equalToConstant: 32).isActive = true
            let heading = stack([number, toggle, badge, symbol(expanded ? "chevron.down" : "chevron.right", color: .tertiaryLabelColor, size: 12)], horizontal: true, spacing: 8)
            steps.addArrangedSubview(heading)
            if expanded {
                if let tierLabel = step.tierLabel {
                    let metaLine = "执行层级：\(step.tier ?? "") \(tierLabel)\(step.reference.map { " · \($0)" } ?? "")"
                    steps.addArrangedSubview(text(metaLine, size: 10, weight: .medium, color: tierColor(step.tier), lines: 0))
                }
                if let gate = step.verificationGate, !gate.isEmpty {
                    steps.addArrangedSubview(text("验收门禁：\(gate)", size: 11, color: .secondaryLabelColor, lines: 0))
                }
                steps.addArrangedSubview(text(step.description, size: 12, color: .secondaryLabelColor, lines: 0))
                let evidence = text(record?.evidence ?? record?.note ?? "尚未核对原始执行记录。", size: 12, color: .secondaryLabelColor, lines: 0)
                evidence.isSelectable = true; steps.addArrangedSubview(evidence)
            }
            if index < workflow.count - 1 { let separator = NSBox(); separator.boxType = .separator; steps.addArrangedSubview(separator) }
        }
        fillWidth(steps); addDocumentView(FrostedSurface(steps, accent: PanelStyle.teal))
        if let source = item.source { addDocumentView(linkButton("飞书需求 ↗", target: source.url)) }
    }

    private func renderCodeAndPreflightSection(_ item: Requirement) {
        let isChecking = preflighting.contains(item.id)
        let isScanningCleanup = scanningCleanup.contains(item.id)
        let isPreparingReview = preparingReview.contains(item.id)
        let preflight = preflights[item.id]
        let ocrBtn = ActionButton(isPreparingReview ? "OCR分析中…" : "OCR 审查") { [weak self] in
            self?.prepareOcrReview(for: item)
        }
        ocrBtn.chip(PanelStyle.violet, selected: reviewPackets[item.id] != nil)
        ocrBtn.isEnabled = !isPreparingReview
        ocrBtn.toolTip = "运行 ocr delegate 确定性筛选文件与语言规则，生成 Qoder (GLM-5.4) 审查包"
        let recheck = ActionButton(isChecking ? "预检中…" : (preflight == nil ? "分支预检" : "重新预检")) { [weak self] in
            self?.runPreflight(for: item, silent: false)
        }
        recheck.accent(PanelStyle.blue)
        recheck.isEnabled = !isChecking
        recheck.toolTip = "核对本需求各服务的本地目录、当前分支与未提交改动"
        let scanCleanBtn = ActionButton(isScanningCleanup ? "扫描中…" : "扫描清理") { [weak self] in
            self?.runCleanupScan(for: item)
        }
        scanCleanBtn.chip(.secondaryLabelColor, selected: false)
        scanCleanBtn.isEnabled = !isScanningCleanup
        scanCleanBtn.toolTip = "只读扫描本需求已合入且工作区干净的本地 Worktree 与需求分支"
        addDocumentView(stack([sectionHeading("代码与分支", icon: "point.3.connected.trianglepath.dotted", color: PanelStyle.blue), spacer(), ocrBtn, scanCleanBtn, recheck], horizontal: true, spacing: 6))

        renderOcrReviewCard(item)

        if let scan = cleanupScans[item.id] {
            let cleanBody = stack(spacing: 6)
            let isCleaning = runningCleanup.contains(item.id)
            let header = stack([
                ColorBadge(scan.safeCount > 0 ? "可安全清理 \(scan.safeCount) 项" : "暂无可自动清理项", color: scan.safeCount > 0 ? PanelStyle.teal : .secondaryLabelColor, size: 10),
                spacer(),
            ], horizontal: true, spacing: 6)
            if scan.safeCount > 0 {
                let runBtn = ActionButton(isCleaning ? "清理中…" : "清理已合入项") { [weak self] in
                    self?.confirmAndRunCleanup(for: item, scan: scan)
                }
                runBtn.accent(PanelStyle.teal, primary: true)
                runBtn.isEnabled = !isCleaning
                header.addArrangedSubview(runBtn)
            }
            cleanBody.addArrangedSubview(header)
            for wt in scan.worktrees {
                let tag = wt.safeToClean ? "✓" : "⚠"
                let c: NSColor = wt.safeToClean ? PanelStyle.teal : PanelStyle.amber
                cleanBody.addArrangedSubview(text("\(tag) Worktree [\(wt.repo)] \(wt.path) — \(wt.reason)", size: 10, color: c, lines: 0))
            }
            for br in scan.branches {
                let tag = br.safeToClean ? "✓" : "⚠"
                let c: NSColor = br.safeToClean ? PanelStyle.teal : PanelStyle.amber
                cleanBody.addArrangedSubview(text("\(tag) 分支 [\(br.repo)] \(br.branch) — \(br.reason)", size: 10, color: c, lines: 0))
            }
            for sk in scan.skipped {
                cleanBody.addArrangedSubview(text("• 保留 [\(sk.repo)] \(sk.branch) — \(sk.reason)", size: 10, color: .secondaryLabelColor, lines: 0))
            }
            if scan.worktrees.isEmpty && scan.branches.isEmpty && scan.skipped.isEmpty {
                cleanBody.addArrangedSubview(text("本需求暂无需要清理的本地 Worktree 或残留分支。", size: 10, color: .secondaryLabelColor, lines: 0))
            }
            fillWidth(cleanBody); addDocumentView(FrostedSurface(cleanBody, accent: scan.safeCount > 0 ? PanelStyle.teal : .secondaryLabelColor, inset: 10))
        }

        if let error = preflightErrors[item.id] {
            let errBody = stack([
                stack([symbol("exclamationmark.triangle.fill", color: PanelStyle.amber, size: 14), text("预检暂不可用", size: 12, weight: .semibold, color: PanelStyle.amber), spacer()], horizontal: true, spacing: 6),
                text(error, size: 11, color: .secondaryLabelColor, lines: 0),
            ], spacing: 6)
            fillWidth(errBody); addDocumentView(FrostedSurface(errBody, accent: PanelStyle.amber, inset: 12))
        } else if let preflight {
            let pfColor = preflightColor(preflight.status)
            let pfHeader = stack([
                ColorBadge(preflightLabel(preflight.status), color: pfColor, size: 10),
                text("核对时间 \(compactTimestamp(preflight.checkedAt))", size: 10, color: .secondaryLabelColor),
                spacer(),
            ], horizontal: true, spacing: 8)
            let pfBody = stack([pfHeader, text(preflight.summary, size: 12, color: PanelStyle.ink, lines: 0)], spacing: 6)
            fillWidth(pfBody); addDocumentView(FrostedSurface(pfBody, accent: pfColor, inset: 12))
        }

        // Merge recorded repos and preflight-discovered repos by basename without duplicates.
        var orderedNames: [String] = []
        var recordedByName: [String: String] = [:]
        for repo in item.repos ?? [] {
            let name = URL(fileURLWithPath: repo).lastPathComponent
            if recordedByName[name] == nil { orderedNames.append(name); recordedByName[name] = repo }
        }
        var preflightByName: [String: RepoPreflightEntry] = [:]
        for entry in preflight?.repos ?? [] {
            if recordedByName[entry.repo] == nil && preflightByName[entry.repo] == nil { orderedNames.append(entry.repo) }
            preflightByName[entry.repo] = entry
        }

        for (index, name) in orderedNames.enumerated() {
            let recordedRepo = recordedByName[name]
            let pf = preflightByName[name]
            let branch = item.branches?.first { $0.repo == recordedRepo || $0.repo.map { URL(fileURLWithPath: $0).lastPathComponent } == name }
            let expectedBranch = pf?.expectedBranch ?? branch?.name
            let copyTarget = expectedBranch ?? pf?.currentBranch
            let copyBranch = ActionButton("") { [weak self] in
                guard let copyTarget else { return }
                NSPasteboard.general.clearContents(); NSPasteboard.general.setString(copyTarget, forType: .string)
                self?.showNotice("已复制 \(name) 分支：\(copyTarget)")
            }
            copyBranch.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "复制需求分支")
            copyBranch.setAccessibilityLabel("复制 \(name) 需求分支"); copyBranch.isEnabled = copyTarget != nil

            var headingViews: [NSView] = [
                symbol("chevron.left.forwardslash.chevron.right", color: pf.map { preflightColor($0.status) } ?? PanelStyle.blue),
                text(name, size: 14, weight: .semibold),
            ]
            if let pf {
                headingViews.append(ColorBadge(preflightLabel(pf.status), color: preflightColor(pf.status), size: 9))
            }
            headingViews.append(spacer())
            headingViews.append(copyBranch)
            let heading = stack(headingViews, horizontal: true, spacing: 6)

            let body = stack([heading], spacing: 7)
            let expectedLabel = text("预期分支  \(expectedBranch ?? "待核对")", size: 12, color: PanelStyle.blue, lines: 0)
            expectedLabel.font = .monospacedSystemFont(ofSize: 12, weight: .medium); expectedLabel.lineBreakMode = .byCharWrapping
            expectedLabel.isSelectable = true
            body.addArrangedSubview(expectedLabel)

            if let pf {
                let actualDesc: String
                let actualColor: NSColor
                if !pf.exists {
                    actualDesc = "实际目录  不存在"
                    actualColor = PanelStyle.red
                } else if !pf.isGitRepo {
                    actualDesc = "实际状态  非 Git 仓库"
                    actualColor = PanelStyle.red
                } else if pf.detached {
                    actualDesc = "当前分支  游离 HEAD (\(pf.head ?? "unknown"))"
                    actualColor = pf.status == "error" ? PanelStyle.red : PanelStyle.amber
                } else {
                    let mismatch = expectedBranch != nil && expectedBranch != "detached" && pf.currentBranch != expectedBranch
                    actualDesc = "当前分支  \(pf.currentBranch ?? "未知")\(pf.head.map { " (\($0))" } ?? "")"
                    actualColor = mismatch || pf.status == "error" ? PanelStyle.red : PanelStyle.teal
                }
                let actualLabel = text(actualDesc, size: 11, weight: .medium, color: actualColor, lines: 0)
                actualLabel.font = .monospacedSystemFont(ofSize: 11, weight: .medium); actualLabel.lineBreakMode = .byCharWrapping
                actualLabel.isSelectable = true
                body.addArrangedSubview(actualLabel)

                if let path = pf.path {
                    let source = pathSourceLabel(pf.pathSource)
                    let pathLabel = text("\(source.isEmpty ? "目录" : source)  \(path)", size: 10, color: .secondaryLabelColor, lines: 0)
                    pathLabel.lineBreakMode = .byCharWrapping; pathLabel.isSelectable = true
                    body.addArrangedSubview(pathLabel)
                }

                for err in pf.errors {
                    body.addArrangedSubview(text("✕ \(err)", size: 11, color: PanelStyle.red, lines: 0))
                }
                for warn in pf.warnings {
                    body.addArrangedSubview(text("⚠ \(warn)", size: 11, color: PanelStyle.amber, lines: 0))
                }

                if (pf.trackedDirty > 0 || pf.untracked > 0) && !pf.dirtySample.isEmpty {
                    let dirtyKey = "\(item.id):\(name)"
                    let expanded = expandedPreflightDirty.contains(dirtyKey)
                    let dirtyToggle = ActionButton(expanded ? "收起改动文件 ↑" : "查看改动样本 (\(pf.trackedDirty + pf.untracked)) ↓") { [weak self] in
                        guard let self else { return }
                        if self.expandedPreflightDirty.contains(dirtyKey) { self.expandedPreflightDirty.remove(dirtyKey) }
                        else { self.expandedPreflightDirty.insert(dirtyKey) }
                        self.render()
                    }
                    dirtyToggle.isBordered = false; dirtyToggle.contentTintColor = PanelStyle.amber
                    body.addArrangedSubview(dirtyToggle)
                    if expanded {
                        let sampleText = text(pf.dirtySample.joined(separator: "\n"), size: 10, color: .secondaryLabelColor, lines: 0)
                        sampleText.font = .monospacedSystemFont(ofSize: 10, weight: .regular)
                        sampleText.lineBreakMode = .byCharWrapping; sampleText.isSelectable = true
                        body.addArrangedSubview(sampleText)
                    }
                }
            }

            let key = "\(item.id):\(index)"
            let details = [branch?.base.map { "基线  \($0)" }, branch?.iteration.map { "迭代  \($0)" }, branch?.worktree.map { "记录目录  \($0)" }].compactMap { $0 }.joined(separator: "\n")
            if !details.isEmpty {
                let disclosure = ActionButton(expandedRepos.contains(key) ? "收起分支信息 ↑" : "基线与记录目录 ↓") { [weak self] in
                    guard let self else { return }
                    if self.expandedRepos.contains(key) { self.expandedRepos.remove(key) } else { self.expandedRepos.insert(key) }
                    self.render()
                }
                disclosure.isBordered = false; disclosure.contentTintColor = .secondaryLabelColor
                body.addArrangedSubview(disclosure)
                if expandedRepos.contains(key) {
                    let label = text(details, size: 11, color: .secondaryLabelColor, lines: 0)
                    label.lineBreakMode = .byCharWrapping; label.isSelectable = true; body.addArrangedSubview(label)
                }
            }
            fillWidth(body)
            addDocumentView(FrostedSurface(body, accent: pf.map { preflightColor($0.status) } ?? PanelStyle.blue))
        }
        if orderedNames.isEmpty {
            addDocumentView(text("代码库信息待核对", size: 12, color: .secondaryLabelColor))
        }
    }

    func sectionHeading(_ title: String, icon: String, color: NSColor) -> NSStackView {
        stack([symbol(icon, color: color), text(title, size: 13, weight: .semibold, color: PanelStyle.ink)], horizontal: true)
    }

    func usageFor(_ item: Requirement) -> RequirementUsage? {
        guard let value = tokenUsage?.items[item.id], value.threadId == item.threadId, value.status != "unlinked" else { return nil }
        return value
    }

    func usageSummary(_ item: Requirement) -> NSView {
        if !item.inIteration && item.threadId == nil { return text("历史记录保留，不计入当前迭代", size: 10, color: .secondaryLabelColor) }
        guard let value = usageFor(item) else {
            if item.threadId == nil { return text("关联原会话后统计 Token 和费用", size: 10, color: .secondaryLabelColor) }
            return text(tokenUsage?.status == "indexing" ? "Token 统计初始化中…" : "Token 暂不可读", size: 10, color: .secondaryLabelColor)
        }
        let client = (value.client.flatMap(ClientID.init(rawValue:)) ?? item.boundClient ?? .codex)
        if client == .qoder, let credits = value.credits, credits > 0, value.usage.totalTokens == 0 {
            let badge = text(String(format: "%.2f Credits", credits), size: 11, weight: .medium, color: PanelStyle.violet)
            badge.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
            let row = stack([badge, spacer(), text("\(value.requests) 次请求 · Qoder", size: 10, color: .secondaryLabelColor)], horizontal: true, spacing: 8)
            row.toolTip = value.note ?? "按本机 Qoder 会话日志累计 Credits"
            return row
        }
        let total = text("\(compactTokens(value.usage.totalTokens)) Token\(value.status == "partial" ? " · 部分" : "")", size: 11, weight: .medium, color: PanelStyle.violet)
        total.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        total.toolTip = "本机累计 \(exactTokens(value.usage.totalTokens)) Token"
        let row = stack([total], horizontal: true, spacing: 8)
        if client != .codex {
            row.toolTip = client == .antigravity
                ? "按本机 Antigravity 会话库与 Powertools 单价统计，含主会话与已关联子代理"
                : "按本机 \(client.displayName) 会话日志累计"
            if let cost = value.cost {
                let price = text("≈ \(usd(cost.estimatedUSD))", size: 11, weight: .medium, color: PanelStyle.teal)
                price.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
                price.toolTip = "\(cost.model) 官方 API 估算价，含主会话与已关联子代理；分项见详情。"
                row.addArrangedSubview(price)
            } else if let credits = value.credits, credits > 0 {
                let c = text(String(format: "%.2f Credits", credits), size: 11, weight: .medium, color: PanelStyle.teal)
                c.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
                row.addArrangedSubview(c)
            }
            row.addArrangedSubview(spacer())
            if client == .antigravity {
                let subTag = value.descendantThreads > 0 ? " 含\(value.descendantThreads)子代理" : ""
                row.addArrangedSubview(text("\(value.requests)次请求\(subTag) \(client.shortLabel)", size: 10, color: .secondaryLabelColor))
            } else {
                row.addArrangedSubview(text("\(value.requests) 次请求 · \(client.shortLabel)", size: 10, color: .secondaryLabelColor))
            }
            return row
        }
        let direct = value.sample?.attribution == "session_id"
        let period = value.sample?.mode == "recent" ? "近24h" : "历史"
        let rate = value.sample?.outputTokensPerSecond.map { String(format: direct ? "%.1f tok/s \(period)" : "≈ %.1f tok/s 估算", $0) } ?? "速度待同步"
        row.toolTip = "累计按原会话记录更新；网关每15秒自动同步。速度优先按会话ID统计，日期与依据见详情。"
        if let cost = value.cost {
            let price = text("≈ \(usd(cost.estimatedUSD))", size: 11, weight: .medium, color: PanelStyle.teal)
            price.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
            price.toolTip = "6.1-sol 估值，含主会话与已关联子代理；实际扣费见详情。"
            row.addArrangedSubview(price)
        }
        row.addArrangedSubview(spacer()); row.addArrangedSubview(text(rate, size: 10, color: .secondaryLabelColor))
        return row
    }

    func usageMetric(_ title: String, value: String, color: NSColor) -> NSView {
        let number = text(value, size: 19, weight: .semibold, color: color)
        number.font = .monospacedDigitSystemFont(ofSize: 19, weight: .semibold)
        return stack([text(title, size: 10, color: .secondaryLabelColor), number], spacing: 4)
    }

    func renderUsageDetail(_ item: Requirement) {
        let body = stack([sectionHeading("Token 用量", icon: "chart.bar.fill", color: PanelStyle.violet)], spacing: 10)
        guard let value = usageFor(item) else {
            body.addArrangedSubview(text(tokenUsage?.status == "indexing" ? "正在首次索引关联会话，稍后自动更新。" : "用量暂不可读，请检查执行连接后刷新。", size: 12, color: .secondaryLabelColor, lines: 0))
            fillWidth(body); addDocumentView(FrostedSurface(body, accent: PanelStyle.violet)); return
        }
        let usageClient = value.client.flatMap(ClientID.init(rawValue:)) ?? item.boundClient ?? .codex
        if usageClient == .antigravity {
            let rightMetric: NSView
            if let cost = value.cost {
                rightMetric = usageMetric("估算费用 (官方 API)", value: "≈ \(usd(cost.estimatedUSD))", color: PanelStyle.teal)
            } else {
                rightMetric = usageMetric("请求次数 (Antigravity)", value: "\(value.requests)", color: PanelStyle.teal)
            }
            let metrics = stack([
                usageMetric("本机累计 Token", value: compactTokens(value.usage.totalTokens), color: PanelStyle.violet),
                rightMetric,
            ], horizontal: true, spacing: 12)
            metrics.distribution = .fillEqually; body.addArrangedSubview(metrics)

            if let cost = value.cost {
                let topLine = NSBox(); topLine.boxType = .separator; body.addArrangedSubview(topLine)
                body.addArrangedSubview(text("普通输入 \(usd(cost.inputUSD))  |  缓存读取 \(usd(cost.cachedInputUSD))  |  输出 \(usd(cost.outputUSD))", size: 10, color: .secondaryLabelColor, lines: 0))
                let pricedCount = cost.pricedRequests ?? value.requests
                let unpricedNote = (cost.unpricedRequests ?? 0) > 0 ? "（另有 \(cost.unpricedRequests!) 条暂缺单价）" : ""
                body.addArrangedSubview(text("模型：\(cost.model)（命中 \(pricedCount)/\(value.requests) 条请求）\(unpricedNote)", size: 10, color: .secondaryLabelColor, lines: 0))
                if let verified = cost.pricingVerifiedAt, !verified.isEmpty {
                    let sourceLabel = cost.pricingSource == "powertools_live" ? "Powertools 实时单价" : "Powertools 官方快照价"
                    body.addArrangedSubview(text("计价来源：\(sourceLabel)（\(verified)），含主会话与已关联子代理", size: 10, color: .secondaryLabelColor, lines: 0))
                }
                let bottomLine = NSBox(); bottomLine.boxType = .separator; body.addArrangedSubview(bottomLine)
            }

            func agyRow(_ label: String, _ count: Int64) {
                let number = text(exactTokens(count), size: 11, weight: .medium)
                number.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium); number.isSelectable = true
                body.addArrangedSubview(stack([text(label, size: 11, color: .secondaryLabelColor), spacer(), number], horizontal: true))
            }
            if value.usage.totalTokens > 0 {
                agyRow("输入（含缓存）", value.usage.inputTokens)
                agyRow("缓存读取（输入的子集）", value.usage.cachedInputTokens)
                agyRow("输出（含推理）", value.usage.outputTokens)
                if value.usage.reasoningOutputTokens > 0 { agyRow("其中推理输出", value.usage.reasoningOutputTokens) }
                agyRow("主会话累计", value.primaryTotalTokens)
                if value.descendantThreads > 0 {
                    agyRow("子代理累计（\(value.descendantThreads) 个）", max(0, value.usage.totalTokens - value.primaryTotalTokens))
                }
            }
            if let sample = value.sample, let tps = sample.outputTokensPerSecond {
                let wait = sample.meanFirstTokenMs.map { String(format: "  |  首字等待 %.2fs", $0 / 1000) } ?? ""
                body.addArrangedSubview(text("输出速度 \(String(format: "%.1f tok/s", tps))\(wait)", size: 11, color: PanelStyle.teal, lines: 0))
            }
            if let note = value.note, !note.isEmpty {
                body.addArrangedSubview(text(note, size: 10, color: .secondaryLabelColor, lines: 0))
            }
            body.addArrangedSubview(text("\(value.requests) 条请求  |  累计更新 \(usageDate(tokenUsage?.indexedAt, time: true))", size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(body); addDocumentView(FrostedSurface(body, accent: PanelStyle.violet)); return
        }
        if usageClient != .codex {
            let primaryMetric = (usageClient == .qoder && (value.credits ?? 0) > 0 && value.usage.totalTokens == 0)
                ? usageMetric("本机累计 Credits", value: String(format: "%.2f", value.credits ?? 0), color: PanelStyle.violet)
                : usageMetric("本机累计 Token", value: compactTokens(value.usage.totalTokens), color: PanelStyle.violet)
            let metrics = stack([primaryMetric, usageMetric("请求次数 · \(usageClient.displayName)", value: "\(value.requests)", color: PanelStyle.teal)], horizontal: true, spacing: 12)
            metrics.distribution = .fillEqually; body.addArrangedSubview(metrics)
            func nonCodexRow(_ label: String, _ count: Int64) {
                let number = text(exactTokens(count), size: 11, weight: .medium)
                number.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium); number.isSelectable = true
                body.addArrangedSubview(stack([text(label, size: 11, color: .secondaryLabelColor), spacer(), number], horizontal: true))
            }
            if value.usage.totalTokens > 0 {
                nonCodexRow("输入（含缓存）", value.usage.inputTokens)
                nonCodexRow("缓存读取（输入的子集）", value.usage.cachedInputTokens)
                if value.usage.cacheWriteInputTokens > 0 { nonCodexRow("缓存写入（输入的子集）", value.usage.cacheWriteInputTokens) }
                nonCodexRow("输出", value.usage.outputTokens)
            }
            if let note = value.note, !note.isEmpty {
                body.addArrangedSubview(text(note, size: 10, color: .secondaryLabelColor, lines: 0))
            }
            body.addArrangedSubview(text("数据来自本机 \(usageClient.displayName) 只读会话日志 · 更新 \(usageDate(tokenUsage?.indexedAt, time: true))", size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(body); addDocumentView(FrostedSurface(body, accent: PanelStyle.violet)); return
        }
        if let gateway = tokenUsage?.gateway {
            let connected = gateway.status == "connected"
            body.addArrangedSubview(text(connected ? "● 网关已连接 · 自动同步 \(usageDate(gateway.lastSyncAt, time: true))" : "● 网关连接待恢复 · 保留上次统计", size: 11, color: connected ? PanelStyle.teal : .systemOrange, lines: 0))
            if gateway.backfillComplete == false, let total = gateway.backfillTotal {
                body.addArrangedSubview(text("正在补齐历史记录 \(gateway.backfillLoaded ?? 0)/\(total)", size: 10, color: .secondaryLabelColor))
            }
            if let message = gateway.message { body.addArrangedSubview(text(message, size: 10, color: .systemOrange, lines: 0)) }
        }
        let direct = value.sample?.attribution == "session_id"
        let speed = value.sample?.outputTokensPerSecond.map { String(format: direct ? "%.1f tok/s" : "≈ %.1f tok/s", $0) } ?? "待明细同步"
        let period = value.sample?.mode == "recent" ? "近24小时" : "历史"
        let metrics = stack([usageMetric("本机累计 Token", value: compactTokens(value.usage.totalTokens), color: PanelStyle.violet),
                             usageMetric("输出速度 · \(period)\(direct ? "" : "估算")", value: speed, color: PanelStyle.teal)], horizontal: true, spacing: 12)
        metrics.distribution = .fillEqually; body.addArrangedSubview(metrics)
        if let cost = value.cost {
            let topLine = NSBox(); topLine.boxType = .separator; body.addArrangedSubview(topLine)
            let fees = stack([usageMetric("估算价值 · 6.1-sol", value: "≈ \(usd(cost.estimatedUSD))", color: PanelStyle.teal),
                              usageMetric("网关已记录扣费", value: cost.actualUSD.map { usd($0) } ?? "待同步", color: PanelStyle.violet)], horizontal: true, spacing: 12)
            fees.distribution = .fillEqually; body.addArrangedSubview(fees)
            body.addArrangedSubview(text("普通输入 \(usd(cost.inputUSD + cost.cacheWriteInputUSD)) · 缓存读取 \(usd(cost.cachedInputUSD)) · 输出 \(usd(cost.outputUSD))", size: 10, color: .secondaryLabelColor, lines: 0))
            if let pricing = tokenUsage?.pricing {
                body.addArrangedSubview(text("每百万 Token：输入 \(usd(pricing.inputPerMillion)) / 缓存 \(usd(pricing.cachedInputPerMillion)) / 输出 \(usd(pricing.outputPerMillion))", size: 10, color: .secondaryLabelColor, lines: 0))
            }
            let billingState = cost.actualComplete ? "" : " · 历史或费用待补齐"
            let inferred = cost.inferredRequests > 0 ? " · \(cost.inferredRequests) 条按计数和时间估算归属" : ""
            body.addArrangedSubview(text("网关账单 \(cost.billedRequests) 条\(billingState)\(inferred)", size: 10, color: .secondaryLabelColor, lines: 0))
            body.addArrangedSubview(text("估值按网关标准价，含缓存与子代理；未加长上下文等附加倍率，缓存写入按普通输入估算。扣费按原模型和实际倍率累计，两者口径不同。", size: 10, color: .secondaryLabelColor, lines: 0))
            let bottomLine = NSBox(); bottomLine.boxType = .separator; body.addArrangedSubview(bottomLine)
        }
        func metricRow(_ label: String, _ count: Int64) {
            let number = text(exactTokens(count), size: 11, weight: .medium)
            number.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium); number.isSelectable = true
            body.addArrangedSubview(stack([text(label, size: 11, color: .secondaryLabelColor), spacer(), number], horizontal: true))
        }
        metricRow("输入（含缓存）", value.usage.inputTokens)
        metricRow("缓存读取（输入的子集）", value.usage.cachedInputTokens)
        if value.usage.cacheWriteInputTokens > 0 { metricRow("缓存写入（输入的子集）", value.usage.cacheWriteInputTokens) }
        metricRow("输出（含推理）", value.usage.outputTokens)
        metricRow("主会话累计", value.primaryTotalTokens)
        if value.descendantThreads > 0 { metricRow("子代理累计 · \(value.descendantThreads) 个", max(0, value.usage.totalTokens - value.primaryTotalTokens)) }
        body.addArrangedSubview(text("\(value.requests) 条请求 · 累计更新 \(usageDate(tokenUsage?.indexedAt, time: true))", size: 10, color: .secondaryLabelColor))
        if let sample = value.sample, let end = sample.end ?? tokenUsage?.sampleEnd {
            let range = "\(usageDate(sample.start ?? tokenUsage?.sampleStart, time: true)) – \(usageDate(end, time: true))"
            body.addArrangedSubview(text("统计范围  \(range)", size: 10, color: .secondaryLabelColor, lines: 0))
            let wait = sample.meanFirstTokenMs.map { String(format: " · 首字等待 %.2fs", $0 / 1000) } ?? ""
            let attribution = direct ? "按会话ID归属 · \(sample.matchedRequests) 条请求" : "样本匹配 \(sample.coverage)"
            body.addArrangedSubview(text("\(attribution)\(wait)", size: 11, color: sample.matchedRequests > 0 ? PanelStyle.teal : .secondaryLabelColor, lines: 0))
            if sample.attribution == "mixed" { body.addArrangedSubview(text("其中 \(sample.directRequests ?? 0) 条按会话ID归属，其余使用计数与时间估算。", size: 10, color: .secondaryLabelColor, lines: 0)) }
            if sample.matchedRequests == 0 { body.addArrangedSubview(text("暂未读取到此需求的有效网关耗时，稍后自动更新。", size: 10, color: .secondaryLabelColor, lines: 0)) }
        }
        if value.status == "partial" || tokenUsage?.status == "unavailable" || !bridgeAvailable {
            body.addArrangedSubview(text("部分日志或连接暂不可读；当前显示可用记录及上次缓存。", size: 10, color: .systemOrange, lines: 0))
        }
        if let error = tokenUsage?.sampleError {
            body.addArrangedSubview(text("CSV 未更新：\(error) 保留上次有效样本。", size: 10, color: .systemOrange, lines: 0))
        }
        body.addArrangedSubview(text("累计含缓存与子代理；缓存和推理不重复相加。速度按输出 / 请求耗时计算，含首字等待；近24小时无新请求时显示历史统计。", size: 10, color: .secondaryLabelColor, lines: 0))
        fillWidth(body); addDocumentView(FrostedSurface(body, accent: PanelStyle.violet))
    }

    func linkButton(_ title: String, target: String) -> NSButton {
        let button = ActionButton(title) {
            guard let url = URL(string: target), ["https", "http"].contains(url.scheme?.lowercased() ?? "") else { return }
            NSWorkspace.shared.open(url)
        }
        button.toolTip = target; return button
    }

    private func resolvedThreadTitle(id: String?, fallback: String?) -> String {
        let live = id.flatMap { activity[$0]?.title }?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let live, !live.isEmpty { return live }
        let stored = fallback?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let stored, !stored.isEmpty { return stored }
        return id.map { String($0.prefix(8)) } ?? ""
    }

    @discardableResult
    func openClientApp(_ client: ClientID, threadId: String? = nil, urlOverride: String? = nil, closePopover: Bool = true) -> Bool {
        let schedule: (NSRunningApplication?, @escaping @MainActor @Sendable () -> Void) -> Void = { targetApp, work in
            if let targetApp {
                NSApplication.shared.yieldActivation(to: targetApp)
            }
            if closePopover {
                self.onRequestClosePopover?()
                // Wait for NSPopover dismissal to settle so macOS does not return focus
                // to the previous app right after we activate the target client.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.07) {
                    Task { @MainActor in work() }
                }
            } else {
                work()
            }
        }

        if client == .codex {
            let targetURL: URL?
            if let urlOverride, let url = URL(string: urlOverride), url.scheme == "codex", url.host == "threads" {
                targetURL = url
            } else if let threadId, threadId.range(of: "^[a-f0-9-]{36}$", options: .regularExpression) != nil {
                targetURL = URL(string: "codex://threads/" + threadId)
            } else {
                targetURL = URL(string: "codex://threads/new?mode=codex")
            }
            guard let url = targetURL, let handlerURL = NSWorkspace.shared.urlForApplication(toOpen: url) else { return false }
            let handlerBundleID = Bundle(url: handlerURL)?.bundleIdentifier
            let runningCodex = handlerBundleID.flatMap { bid in
                NSRunningApplication.runningApplications(withBundleIdentifier: bid).first(where: { $0.activationPolicy == .regular })
            }
            schedule(runningCodex) {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                NSWorkspace.shared.open(url, configuration: config) { app, _ in
                    DispatchQueue.main.async {
                        app?.unhide()
                        app?.activate(options: [.activateAllWindows])
                    }
                }
            }
            return true
        }

        let appPath = client.appPath.flatMap { FileManager.default.fileExists(atPath: $0) ? $0 : nil }
        let runningApp = client.bundleIdentifier.flatMap { bundleID -> NSRunningApplication? in
            let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
            return apps.first(where: { $0.activationPolicy == .regular }) ?? apps.first
        }
        let fallbackURL: URL? = {
            if let urlOverride, let url = URL(string: urlOverride), ["antigravity", "qoder-app", "qoder"].contains(url.scheme ?? "") {
                return url
            }
            return URL(string: "\(client.urlScheme)://")
        }()
        guard appPath != nil || runningApp != nil || (fallbackURL.flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) } != nil) else {
            return false
        }

        schedule(runningApp) {
            if let running = runningApp {
                running.unhide()
                _ = running.activate(options: [.activateAllWindows])
            }
            if let appPath {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: appPath), configuration: config) { app, _ in
                    DispatchQueue.main.async {
                        app?.unhide()
                        app?.activate(options: [.activateAllWindows])
                    }
                }
            } else if runningApp == nil, let fallbackURL {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                NSWorkspace.shared.open(fallbackURL, configuration: config) { app, _ in
                    DispatchQueue.main.async {
                        app?.unhide()
                        app?.activate(options: [.activateAllWindows])
                    }
                }
            }
        }
        return true
    }

    private func logAutoCompose(_ line: String) {
        let logURL = URL(fileURLWithPath: configuration.workspace + "/.local/menu-bar/auto-compose.log")
        let entry = "\(ISO8601DateFormatter().string(from: Date())) \(line)\n"
        guard let data = entry.data(using: .utf8) else { return }
        if FileManager.default.fileExists(atPath: logURL.path),
           let handle = try? FileHandle(forWritingTo: logURL) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
        } else {
            try? data.write(to: logURL)
        }
    }

    private func postCommandKey(_ keyCode: CGKeyCode, completion: (() -> Void)? = nil) {
        DispatchQueue.global(qos: .userInteractive).async {
            let source = CGEventSource(stateID: .hidSystemState)
            let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: true)
            cmdDown?.flags = .maskCommand
            let keyDown = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true)
            keyDown?.flags = .maskCommand
            let keyUp = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
            keyUp?.flags = .maskCommand
            let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: false)

            cmdDown?.post(tap: .cgSessionEventTap)
            usleep(18_000)
            keyDown?.post(tap: .cgSessionEventTap)
            usleep(35_000)
            keyUp?.post(tap: .cgSessionEventTap)
            usleep(18_000)
            cmdUp?.post(tap: .cgSessionEventTap)

            if let completion {
                DispatchQueue.main.async { completion() }
            }
        }
    }

    // Only triggers Cmd+N (New Conversation) and Cmd+V (Paste) after verifying the target app
    // is frontmost and Accessibility is explicitly authorized. Never presses Return/Enter.
    private func scheduleAutoNewChatAndPaste(for client: ClientID) {
        let trusted = AXIsProcessTrusted()
        guard trusted, let bundleID = client.bundleIdentifier else {
            logAutoCompose("client=\(client.rawValue) trusted=\(trusted) step=skipped_untrusted")
            return
        }
        logAutoCompose("client=\(client.rawValue) trusted=true step=wait_frontmost target=\(bundleID)")
        let deadline = Date().addingTimeInterval(2.5)
        func waitForFrontmost() {
            let current = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "none"
            if current == bundleID {
                self.logAutoCompose("client=\(client.rawValue) step=frontmost_ready")
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) { [weak self] in
                    guard let self, NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleID else { return }
                    self.logAutoCompose("client=\(client.rawValue) step=post_cmd_n")
                    self.postCommandKey(0x2D) { [weak self] in
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
                            guard let self, NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleID else { return }
                            self.logAutoCompose("client=\(client.rawValue) step=post_cmd_v")
                            self.postCommandKey(0x09)
                        }
                    }
                }
                return
            }
            if Date() < deadline {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { waitForFrontmost() }
            } else {
                self.logAutoCompose("client=\(client.rawValue) step=frontmost_timeout last=\(current)")
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { waitForFrontmost() }
    }

    private func requestAccessibilityPermissionPrompt() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        let options = [key: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
    }

    private func promptAutoComposeGuidance(for client: ClientID) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "在 \(client.displayName) 中创建新会话"
        alert.informativeText = """
        需求指令已复制到剪贴板。

        \(client.displayName) 未开放类似 Codex 的外部预填深链：
        • 授予「迭代工作台」辅助功能权限后，点「创建会话」会自动切到 \(client.displayName)、新建会话（⌘N）并粘贴指令（⌘V），仍由你手动回车发送。
        • 不授权也可立即切到 \(client.displayName)，手动按 ⌘N 新建会话、⌘V 粘贴并回车发送；发送后约 15 秒内工作台会自动绑定。
        """
        alert.addButton(withTitle: "手动 ⌘N / ⌘V 打开")
        alert.addButton(withTitle: "前往开启辅助功能")
        alert.addButton(withTitle: "不再提醒并打开")
        onModalPresentationChanged?(true)
        let response = alert.runModal()
        onModalPresentationChanged?(false)
        if response == .alertSecondButtonReturn {
            requestAccessibilityPermissionPrompt()
        } else if response == .alertThirdButtonReturn {
            UserDefaults.standard.set(true, forKey: "dismissedAutoComposeGuide")
        }
    }

    func openThread(_ id: String?, client: ClientID = .codex, title: String? = nil) {
        guard let id, id.range(of: "^[a-f0-9-]{36}$", options: .regularExpression) != nil else { return }
        if client == .codex {
            if !openClientApp(.codex, threadId: id) {
                showNotice("无法唤起 Codex（codex://），请确认桌面端已安装。", warning: true)
            }
            return
        }
        let label = resolvedThreadTitle(id: id, fallback: title)
        if client == .antigravity {
            guard openClientApp(.antigravity, threadId: id) else {
                showNotice("无法打开 Antigravity，请确认已安装该桌面应用。", warning: true)
                return
            }
            AntigravityNavigator.focusConversation(threadId: id, title: label, preserveClipboard: false) { [weak self] switched, reason in
                if switched {
                    let hint = "已切到 Antigravity 会话「\(label)」"
                    self?.showNotice(hint)
                    FloatingToast.show(hint)
                } else {
                    if !label.isEmpty {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(label, forType: .string)
                    }
                    let hint = reason == "needs_accessibility"
                        ? "已切到 Antigravity，已复制「\(label)」（授予辅助功能权限可自动直达）"
                        : "已切到 Antigravity，已复制会话名「\(label)」（⌘V 搜索定位）"
                    self?.showNotice(hint)
                    FloatingToast.show(hint)
                }
            }
            return
        }
        if !label.isEmpty {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(label, forType: .string)
        }
        if openClientApp(client, threadId: id) {
            let hint = "已切到 \(client.displayName)，已复制会话名「\(label)」（⌘V 搜索定位）"
            showNotice(hint)
            FloatingToast.show(hint)
        } else {
            showNotice("无法打开 \(client.displayName)，请确认已安装该桌面应用。", warning: true)
        }
    }

    func prepareOcrReview(for item: Requirement) {
        if preparingReview.contains(item.id) { return }
        preparingReview.insert(item.id)
        reviewErrors.removeValue(forKey: item.id)
        showNotice("正在通过 ocr delegate 确定性筛选文件并匹配规则…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> OcrReviewPacket in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("prepareReview", fields: ["id": item.id])
                return try JSONDecoder().decode(OcrReviewPacket.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.preparingReview.remove(item.id)
                switch result {
                case .success(let packet):
                    self.reviewPackets[item.id] = packet
                    self.reviewErrors.removeValue(forKey: item.id)
                    self.showNotice(packet.summary, warning: packet.totalReviewable == 0)
                case .failure(let error):
                    self.reviewErrors[item.id] = error.localizedDescription
                    self.showNotice("准备 OCR 审查包失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func renderOcrReviewCard(_ item: Requirement) {
        if let err = reviewErrors[item.id] {
            let errBody = stack([
                stack([symbol("exclamationmark.triangle.fill", color: PanelStyle.amber, size: 13), text("OCR 审查包生成失败", size: 12, weight: .semibold, color: PanelStyle.amber), spacer()], horizontal: true, spacing: 6),
                text(err, size: 11, color: .secondaryLabelColor, lines: 0),
            ], spacing: 6)
            fillWidth(errBody)
            addDocumentView(FrostedSurface(errBody, accent: PanelStyle.amber, inset: 12))
            return
        }
        guard let packet = reviewPackets[item.id] else { return }
        let body = stack(spacing: 8)
        let badgeColor: NSColor = packet.totalReviewable > 0 ? PanelStyle.violet : .secondaryLabelColor
        let header = stack([
            symbol("checkmark.shield.fill", color: badgeColor, size: 14),
            text("OCR × Qoder (\(packet.model))", size: 12, weight: .semibold, color: PanelStyle.ink),
            ColorBadge("待审 \(packet.totalReviewable) 文件 · +\(packet.totalInsertions)/-\(packet.totalDeletions)", color: badgeColor, size: 10),
            spacer(),
            text(compactTimestamp(packet.generatedAt), size: 10, color: .secondaryLabelColor),
        ], horizontal: true, spacing: 6)
        body.addArrangedSubview(header)
        body.addArrangedSubview(text(packet.summary, size: 11, color: PanelStyle.ink, lines: 0))
        if !packet.rulePatterns.isEmpty {
            let ruleText = "命中规则（\(packet.rulePatterns.count)）：" + packet.rulePatterns.prefix(5).joined(separator: "、")
            body.addArrangedSubview(text(ruleText, size: 10, color: .secondaryLabelColor, lines: 0))
        }
        for repo in packet.repos {
            let rangeDesc = repo.from.map { "\($0)..\(repo.to ?? "HEAD")" } ?? "workspace"
            let line = "• [\(repo.repo)] \(rangeDesc) · 待审 \(repo.reviewableCount) / 排除 \(repo.excludedCount)（+\(repo.totalInsertions)/-\(repo.totalDeletions)）"
            body.addArrangedSubview(text(line, size: 10, color: repo.error != nil ? PanelStyle.red : .secondaryLabelColor, lines: 0))
            if let note = repo.uncommittedNote, !note.isEmpty {
                body.addArrangedSubview(text("  ⚠ \(note)", size: 10, color: PanelStyle.amber, lines: 0))
            }
            if let files = repo.reviewableFiles, !files.isEmpty {
                let sample = files.prefix(4).map(\.path).joined(separator: "，")
                let suffix = files.count > 4 ? " 等 \(files.count) 个文件" : ""
                body.addArrangedSubview(text("  文件：\(sample)\(suffix)", size: 10, color: .secondaryLabelColor, lines: 2))
            }
        }
        let launchQoderBtn = ActionButton("唤起 Qoder 审查") { [weak self] in
            guard let self else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(packet.prompt, forType: .string)
            let opened = self.openClientApp(.qoder, closePopover: true)
            if opened {
                if AXIsProcessTrusted() {
                    self.scheduleAutoNewChatAndPaste(for: .qoder)
                    FloatingToast.show("已在 Qoder 新建并预填 OCR 审查包，请确认模型为 GLM-5.4 后回车发送", duration: 3.6)
                } else {
                    FloatingToast.show("已复制 OCR 审查包并打开 Qoder，请在 GLM-5.4 会话按 ⌘V 发送", duration: 3.4)
                }
            } else {
                self.showNotice("已复制 OCR 审查包，但未检测到 Qoder.app，请手动打开粘贴。", warning: true)
            }
        }
        launchQoderBtn.accent(PanelStyle.violet, primary: true)
        launchQoderBtn.isEnabled = packet.totalReviewable > 0

        let copyPromptBtn = ActionButton("复制审查包") { [weak self] in
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(packet.prompt, forType: .string)
            self?.showNotice("已复制 OCR × Qoder (GLM-5.4) 审查 Prompt 到剪贴板。")
        }
        copyPromptBtn.chip(PanelStyle.blue, selected: false)

        let openPromptBtn = ActionButton("查看文件") {
            NSWorkspace.shared.open(URL(fileURLWithPath: packet.promptPath))
        }
        openPromptBtn.chip(.secondaryLabelColor, selected: false)

        let actions = stack([launchQoderBtn, copyPromptBtn, openPromptBtn, spacer()], horizontal: true, spacing: 6)
        body.addArrangedSubview(actions)
        fillWidth(body)
        addDocumentView(FrostedSurface(body, accent: badgeColor, inset: 12))
    }

    func runPreflight(for item: Requirement, silent: Bool = false, completion: ((Result<RepoPreflightResult, Error>) -> Void)? = nil) {
        if preflighting.contains(item.id) { return }
        preflighting.insert(item.id)
        preflightErrors.removeValue(forKey: item.id)
        if !silent { showNotice("正在核对 \(item.title) 的项目目录与分支…"); render() }
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> RepoPreflightResult in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("preflight", fields: ["id": item.id])
                return try JSONDecoder().decode(RepoPreflightResult.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.preflighting.remove(item.id)
                switch result {
                case .success(let report):
                    self.preflights[item.id] = report
                    self.preflightErrors.removeValue(forKey: item.id)
                    if !silent {
                        self.showNotice("预检完成（\(preflightLabel(report.status))）：\(report.summary)", warning: report.status == "error" || report.status == "warn")
                    }
                case .failure(let error):
                    self.preflightErrors[item.id] = error.localizedDescription
                    if !silent {
                        self.showNotice("项目预检失败：\(error.localizedDescription)", warning: true)
                    }
                }
                self.render()
                completion?(result)
            }
        }
    }

    func continueItem(_ item: Requirement) {
        guard !sending.contains(item.id), !continuingCheck.contains(item.id) else { return }
        continuingCheck.insert(item.id)
        showNotice("继续前正在预检项目目录与分支…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> RepoPreflightResult in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("preflight", fields: ["id": item.id])
                return try JSONDecoder().decode(RepoPreflightResult.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.continuingCheck.remove(item.id)
                switch result {
                case .success(let preflight):
                    self.preflights[item.id] = preflight
                    self.preflightErrors.removeValue(forKey: item.id)
                    if !preflight.needsConfirmation {
                        self.dispatchContinue(item)
                    } else {
                        self.render()
                        self.confirmContinueAfterPreflight(item, preflight: preflight)
                    }
                case .failure(let error):
                    self.preflightErrors[item.id] = error.localizedDescription
                    self.showNotice("分支预检失败：\(error.localizedDescription)，已停止自动发送。", warning: true)
                    self.render()
                }
            }
        }
    }

    private func confirmContinueAfterPreflight(_ item: Requirement, preflight: RepoPreflightResult) {
        let alert = NSAlert()
        let isError = preflight.status == "error"
        alert.alertStyle = isError ? .critical : .warning
        alert.messageText = isError ? "项目与分支预检发现风险" : "继续执行前的分支预检提示"

        var detailLines = [preflight.summary]
        for repo in preflight.repos.prefix(5) {
            let issues = repo.errors + repo.warnings
            if !issues.isEmpty {
                detailLines.append("• \(repo.repo)：\(issues.joined(separator: "；"))")
            } else if let current = repo.currentBranch {
                detailLines.append("• \(repo.repo)：当前分支 \(current)（正常）")
            }
        }
        alert.informativeText = detailLines.joined(separator: "\n")

        if isError {
            alert.addButton(withTitle: "查看预检详情")
            alert.addButton(withTitle: "仍要继续")
            alert.addButton(withTitle: "取消")
        } else {
            alert.addButton(withTitle: "仍要继续")
            alert.addButton(withTitle: "查看预检详情")
            alert.addButton(withTitle: "取消")
        }

        onModalPresentationChanged?(true)
        let response = alert.runModal()
        onModalPresentationChanged?(false)

        let proceed: Bool
        let openDetail: Bool
        if isError {
            openDetail = response == .alertFirstButtonReturn
            proceed = response == .alertSecondButtonReturn
        } else {
            proceed = response == .alertFirstButtonReturn
            openDetail = response == .alertSecondButtonReturn
        }

        if openDetail {
            showNotice("已打开预检详情，核对项目目录与分支后再继续。", warning: isError)
            selectRequirementForDetail(item.id)
        } else if proceed {
            dispatchContinue(item)
        } else {
            showNotice("已取消继续执行，可先处理分支或工作目录。")
            render()
        }
    }

    private func dispatchContinue(_ item: Requirement) {
        guard !sending.contains(item.id) else { return }
        let client = item.effectiveClient(default: activeClient)
        if !client.supportsDirectContinue && !bridgeAvailable {
            let prompt = item.fallbackPrompt(workflow)
            NSPasteboard.general.clearContents(); NSPasteboard.general.setString(prompt, forType: .string)
            let opened = openClientApp(client, threadId: item.threadId)
            let label = resolvedThreadTitle(id: item.threadId, fallback: item.threadTitle ?? item.title)
            if opened && client == .antigravity, let tid = item.threadId {
                AntigravityNavigator.focusConversation(threadId: tid, title: label, preserveClipboard: true) { switched, _ in
                    FloatingToast.show(switched ? "已切到「\(label)」，继续指令已复制（⌘V 发送）" : "已切到 Antigravity，继续指令已复制（⌘V 发送）")
                }
            }
            showNotice(opened
                ? "已复制继续指令并打开 \(client.displayName)，请在原会话「\(label)」粘贴发送。"
                : "已复制继续指令，请手动打开 \(client.displayName) 并粘贴发送。", warning: !opened)
            render()
            return
        }
        sending.insert(item.id)
        showNotice(client.supportsDirectContinue ? "正在核对原会话并发送继续指令…" : "正在准备 \(client.displayName) 继续指令…")
        render()
        let bridge = self.bridge, requestID = UUID().uuidString.lowercased(), workflow = self.workflow
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result<Data, Error> { () -> Data in
                try bridge.request("continue", fields: ["id": item.id, "requestId": requestID])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.sending.remove(item.id)
                switch result {
                case .success(let data):
                    let receipt = try? JSONDecoder().decode(ContinueReceipt.self, from: data)
                    if receipt?.status == "manual_open" {
                        let targetClient = receipt?.client.flatMap(ClientID.init(rawValue:)) ?? client
                        let prompt = receipt?.prompt ?? item.fallbackPrompt(workflow)
                        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(prompt, forType: .string)
                        let opened = self.openClientApp(targetClient, threadId: item.threadId, urlOverride: receipt?.url)
                        let label = self.resolvedThreadTitle(id: item.threadId, fallback: item.threadTitle ?? item.title)
                        if opened && targetClient == .antigravity, let tid = item.threadId {
                            AntigravityNavigator.focusConversation(threadId: tid, title: label, preserveClipboard: true) { switched, _ in
                                FloatingToast.show(switched ? "已切到「\(label)」，继续指令已复制（⌘V 发送）" : "已切到 Antigravity，继续指令已复制（⌘V 发送）")
                            }
                        }
                        self.showNotice(opened
                            ? (receipt?.message ?? "已复制继续指令并打开 \(targetClient.displayName)，请在原会话粘贴发送。")
                            : "继续指令已复制，但无法打开 \(targetClient.displayName)，请手动打开后粘贴。", warning: !opened)
                    } else {
                        self.showNotice(receipt?.message ?? "已发送到原会话，客户端将继续执行。")
                    }
                case .failure(let error): self.showNotice(error.localizedDescription, warning: true)
                }
                self.render(); self.refresh(includeBridge: true)
            }
        }
    }

    func createDraft(_ item: Requirement) {
        guard item.threadId == nil, !preparingDrafts.contains(item.id) else { return }
        let targetClient = drafts[item.id]?.client.flatMap(ClientID.init(rawValue:)) ?? activeClient
        preparingDrafts.insert(item.id); showNotice("正在准备 \(targetClient.displayName) 草稿…"); render()
        let bridge = self.bridge, requestID = UUID().uuidString.lowercased(), workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result<DraftReceipt, Error> { () -> DraftReceipt in
                try bridge.ensureRunning(workspace: workspace)
                let payload = try bridge.request("createDraft", fields: ["id": item.id, "requestId": requestID, "client": targetClient.rawValue])
                return try JSONDecoder().decode(DraftReceipt.self, from: payload)
            }
            DispatchQueue.main.async { [weak self] in
                self?.handleCreateDraftResult(result, item: item, targetClient: targetClient, bridge: bridge)
            }
        }
    }

    private func handleCreateDraftResult(_ result: Result<DraftReceipt, Error>, item: Requirement, targetClient: ClientID, bridge: BridgeClient) {
        self.preparingDrafts.remove(item.id)
        switch result {
        case .success(let receipt):
            let draftClient = receipt.client.flatMap(ClientID.init(rawValue:)) ?? targetClient
            if let rawURL = receipt.url, let url = URL(string: rawURL) {
                let validScheme = (draftClient == .codex && url.scheme == "codex" && url.host == "threads")
                    || (draftClient == .antigravity && url.scheme == "antigravity")
                    || (draftClient == .qoder && ["qoder-app", "qoder"].contains(url.scheme ?? ""))
                guard validScheme else {
                    self.showNotice("客户端草稿入口无法识别，请刷新后重试。", warning: true); self.render(); return
                }
            }
            if let prompt = receipt.prompt, (receipt.status == "prepared" || !draftClient.supportsDeepLinkThread) {
                NSPasteboard.general.clearContents(); NSPasteboard.general.setString(prompt, forType: .string)
            }
            let shouldAutoCompose = !draftClient.supportsDeepLinkThread && receipt.status == "prepared"
            let hasAccessibility = AXIsProcessTrusted()
            if shouldAutoCompose && !hasAccessibility && !UserDefaults.standard.bool(forKey: "dismissedAutoComposeGuide") {
                self.promptAutoComposeGuidance(for: draftClient)
            }
            guard self.openClientApp(draftClient, urlOverride: receipt.url, closePopover: true) else {
                self.showNotice("无法打开 \(draftClient.displayName)；指令已复制，请打开后粘贴。", warning: true); self.render(); return
            }
            if shouldAutoCompose && AXIsProcessTrusted() {
                self.scheduleAutoNewChatAndPaste(for: draftClient)
            }
            self.drafts[item.id] = receipt
            if draftClient == .codex {
                self.showNotice(receipt.message ?? "草稿已打开，请选择项目后手动发送。")
            } else if shouldAutoCompose && AXIsProcessTrusted() {
                self.showNotice("已在 \(draftClient.displayName) 新建会话并预填指令；确认后回车发送即可自动绑定。")
            } else if receipt.status == "prepared" {
                self.showNotice("已复制指令并切到 \(draftClient.displayName)：按 ⌘N 新建会话 → ⌘V 粘贴发送，随后自动绑定。")
            } else {
                self.showNotice("已切到 \(draftClient.displayName) 并重新复制指令；若尚未新建，请按 ⌘N 新建后 ⌘V 粘贴发送。")
            }
            if let originalRequest = receipt.requestId {
                DispatchQueue.global(qos: .utility).async { _ = try? bridge.request("draftOpened", fields: ["id": item.id, "requestId": originalRequest]) }
            }
        case .failure(let error): self.showNotice(error.localizedDescription, warning: true)
        }
        self.render(); self.refresh(includeBridge: true)
    }

    func cancelDraft(_ item: Requirement) {
        let bridge = self.bridge
        DispatchQueue.global(qos: .utility).async {
            let result = Result<Data, Error> { () -> Data in
                try bridge.request("cancelDraft", fields: ["id": item.id])
            }
            DispatchQueue.main.async { [weak self] in
                switch result {
                case .success: self?.showNotice("已取消待关联。客户端草稿内容保留，请先处理输入框再创建其他需求。")
                case .failure(let error): self?.showNotice(error.localizedDescription, warning: true)
                }
                self?.refresh(includeBridge: true)
            }
        }
    }

    func copyPrompt(_ item: Requirement) {
        let bridge = self.bridge, workflow = self.workflow
        DispatchQueue.global(qos: .userInitiated).async {
            let data = try? bridge.request("prompt", fields: ["id": item.id])
            let response = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] }
            let prompt = response?["prompt"] ?? item.fallbackPrompt(workflow)
            DispatchQueue.main.async { [weak self] in
                NSPasteboard.general.clearContents(); NSPasteboard.general.setString(prompt, forType: .string)
                self?.showNotice("已复制，到原会话粘贴发送即可。")
            }
        }
    }

    @objc func filterChanged() { scroll.contentView.scroll(to: .zero); render() }
    @objc func clientChanged() {
        let next = ClientID.fromSegment(clientSwitcher.selectedSegment)
        switchClient(to: next)
    }

    func switchClient(to next: ClientID) {
        if next == activeClient && !switchingClient { return }
        switchingClient = true
        activeClient = next
        UserDefaults.standard.set(next.rawValue, forKey: "selectedWorkbenchClient")
        clientSwitcher.selectedSegment = next.segmentIndex
        showNotice("正在切换默认接入客户端为 \(next.displayName)…")
        updateFooter(); render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request("setClient", fields: ["client": next.rawValue])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.switchingClient = false
                switch result {
                case .success:
                    self.showNotice("已切换默认接入客户端为 \(next.displayName)（已有需求保留原绑定客户端）。")
                    self.refresh(includeBridge: true)
                case .failure(let error):
                    self.showNotice("本地已切换为 \(next.displayName)，但同步执行桥失败：\(error.localizedDescription)", warning: true)
                }
                self.updateFooter(); self.render()
            }
        }
    }

    @objc func selectClientFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let client = ClientID(rawValue: raw) else { return }
        switchClient(to: client)
    }

    @objc func iterationChanged() {
        iterationSelection.version = iterationPicker.selectedItem?.representedObject as? String
        blockerFilter = .all
        loadedReleaseVersion = nil
        notifyStatusChanged()
        scroll.contentView.scroll(to: .zero)
        rightScroll.contentView.scroll(to: .zero)
        if showingReleaseOverview {
            loadReleaseSummary()
        }
        if showingScheduleView {
            scheduleInputVersion = nil
        }
        render()
    }
    func controlTextDidChange(_ notification: Notification) { scroll.contentView.scroll(to: .zero); render() }

    func showMore() {
        let menu = NSMenu()
        let clientMenuItem = NSMenuItem(title: "切换接入客户端（\(activeClient.displayName)）", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        for client in ClientID.allCases {
            let item = NSMenuItem(title: client.displayName, action: #selector(selectClientFromMenu(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = client.rawValue
            item.state = client == activeClient ? .on : .off
            submenu.addItem(item)
        }
        clientMenuItem.submenu = submenu
        menu.addItem(clientMenuItem)
        let ocrReadyText = (ocrStatus?.readyForQoderDelegate == true) ? "OCR × Qoder 审查（已就绪）" : (ocrStatus?.installed == true ? "OCR × Qoder 审查（缺 Qoder Skill）" : "OCR × Qoder 审查（待核对）")
        let ocrInfoItem = NSMenuItem(title: ocrReadyText, action: nil, keyEquivalent: "")
        ocrInfoItem.isEnabled = false
        menu.addItem(ocrInfoItem)
        menu.addItem(.separator())
        let autoComposeTitle = AXIsProcessTrusted() ? "自动新建会话并预填（已生效）" : "授权自动新建会话并预填（未生效）…"
        for (title, action) in [
            ("打开全栈网页端 (V2) ↗", #selector(openWebV2)),
            ("按飞书链接/ID 导入纯前端需求…", #selector(importFeishuFromMenu)),
            ("同步迭代需求 (MCP)", #selector(syncRequirements)),
            ("一键更新工作台", #selector(runManualSelfUpdate)),
            ("强制重编并更新工作台", #selector(runForceSelfUpdate)),
            ("网关使用记录 ↗", #selector(openGatewayUsage)),
            ("检查连接（\(activeClient.displayName)）", #selector(checkClient)),
            (autoComposeTitle, #selector(toggleAutoComposePermission)),
            ("恢复执行连接…", #selector(recoverBridge)),
            ("打开数据目录", #selector(revealData)),
        ] {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: ""); item.target = self; menu.addItem(item)
        }
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "退出迭代工作台", action: #selector(quitApp), keyEquivalent: "q"); quit.target = self; menu.addItem(quit)
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: more.bounds.minY), in: more)
    }

    @objc private func importFeishuFromMenu() {
        promptImportFeishuRequirement()
    }

    private func promptImportFeishuRequirement() {
        let alert = NSAlert()
        alert.messageText = "按飞书链接 / ID 导入需求"
        alert.informativeText = "适用于纯前端或非后端主责的飞书需求（如 https://project.feishu.cn/xlb/story/detail/7209706644 或 7209706644）。导入后自动匹配迭代、PRD 与妙记，并受保护不会被刷新移出。"
        alert.addButton(withTitle: "立即导入")
        alert.addButton(withTitle: "取消")
        let inputField = NSTextField(frame: NSRect(x: 0, y: 0, width: 380, height: 24))
        inputField.placeholderString = "粘贴飞书需求链接或 10 位需求 ID"
        alert.accessoryView = inputField
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn {
            let val = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !val.isEmpty else {
                showNotice("请输入飞书需求链接或需求 ID。", warning: true)
                return
            }
            performBridgeAction("importFeishuRequirement", fields: ["input": val], success: "已导入飞书需求并写入本地工作台。")
        }
    }

    private func openQoderSession(for item: Requirement) {
        performBridgeAction("openQoderSession", fields: ["id": item.id], success: "已直连 Qoder 原会话。")
    }

    private func updateDagNode(_ item: Requirement, nodeKey: String, status: String, evidence: String) {
        performBridgeAction(
            "updateDagNode",
            fields: ["id": item.id, "nodeKey": nodeKey, "status": status, "evidence": evidence],
            success: status == "skipped" ? "已跳过该步骤。" : "已更新流水线进度。"
        )
    }

    private func dispatchDagToQoder(_ item: Requirement, nodeKey: String? = nil, copyOnly: Bool = false) {
        showNotice(copyOnly ? "正在生成本步最新全栈提示词…" : "正在将本步指令发往 Qoder 原会话…")
        let bridge = self.bridge, workspace = configuration.workspace
        var fields: [String: Any] = ["id": item.id, "copyOnly": copyOnly]
        if let k = nodeKey, !k.isEmpty { fields["nodeKey"] = k }
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> [String: Any] in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("dispatchNodeToQoder", fields: fields)
                return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            }
            DispatchQueue.main.async { [weak self] in
                switch result {
                case .success(let obj):
                    if let prompt = obj["prompt"] as? String, !prompt.isEmpty {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(prompt, forType: .string)
                    }
                    let msg = (obj["message"] as? String) ?? (copyOnly ? "已复制本步提示词。" : "已发往 Qoder 原会话并同步复制到剪贴板。")
                    self?.showNotice(copyOnly ? "\(msg)（已复制到剪贴板）" : msg)
                    self?.refresh(includeBridge: true)
                case .failure(let error):
                    self?.showNotice(error.localizedDescription, warning: true)
                }
            }
        }
    }

    private func updateMcpStatusUI() {
        let effOk = mcpStatus?.efficiency?.configured ?? false
        let obsOk = mcpStatus?.observability?.configured ?? false
        mcpStatusButton.title = effOk ? "MCP ✓" : "MCP 未配"
        mcpStatusButton.chip(effOk ? PanelStyle.teal : PanelStyle.amber, selected: false)
        mcpStatusButton.toolTip = "轻舟 MCP：\(effOk ? "已配置" : "未配置 PAT") | 观测 MCP：\(obsOk ? "已配置" : "未配置")（点击实测连通性）"
    }

    private func checkMcpHealthAction() {
        showNotice("正在探测轻舟 MCP 连通性…")
        performBridgeAction("checkMcpHealth", fields: [:], success: "轻舟 MCP 连通正常。")
    }

    private func syncQingzhouMcpAction(for item: Requirement) {
        showNotice("正在通过轻舟 MCP 同步 #\(item.id) 任务与分支…")
        performBridgeAction("syncQingzhouMcp", fields: ["id": item.id], success: "已通过轻舟 MCP 同步任务与分支上下文。")
    }

    private func promptPrepareQingzhouBranch(for item: Requirement) {
        let taskServices = (item.deliveryContext?.tasks ?? []).compactMap(\.application).filter { !$0.isEmpty }
        let repoNames = (item.repos ?? []).map { URL(fileURLWithPath: $0).lastPathComponent }.filter { !$0.isEmpty }
        let candidates = Array(Set(taskServices + repoNames)).sorted()
        let alert = NSAlert()
        alert.messageText = "轻舟 MCP 一键建分支并绑迭代"
        alert.informativeText = "直接调用轻舟 MCP 自动补齐代码任务、创建需求分支并绑定规划迭代（强制锚定版本号 \(item.version)，绝不误建次日分支）。"
        alert.addButton(withTitle: "MCP 建分支并绑迭代")
        alert.addButton(withTitle: "取消")

        let box = NSStackView()
        box.orientation = .vertical
        box.alignment = .leading
        box.spacing = 6
        box.frame = NSRect(x: 0, y: 0, width: 340, height: 86)

        let svcField = NSTextField(frame: NSRect(x: 0, y: 0, width: 336, height: 24))
        svcField.stringValue = candidates.first ?? ""
        svcField.placeholderString = candidates.isEmpty ? "服务名，如 som-mall / erp-mall / som-web" : "可选：\(candidates.joined(separator: " / "))"

        let row2 = NSStackView()
        row2.orientation = .horizontal
        row2.spacing = 8
        let sidePopup = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 120, height: 24), pullsDown: false)
        sidePopup.addItems(withTitles: ["BACKEND", "PC", "APP"])
        let iterField = NSTextField(frame: NSRect(x: 0, y: 0, width: 180, height: 24))
        iterField.stringValue = item.version
        iterField.placeholderString = "规划迭代 YYYYMMDD（如 20270111）"
        row2.addArrangedSubview(sidePopup)
        row2.addArrangedSubview(iterField)

        box.addArrangedSubview(svcField)
        box.addArrangedSubview(row2)
        alert.accessoryView = box
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn {
            let svc = svcField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !svc.isEmpty else {
                showNotice("请输入轻舟服务名。", warning: true)
                return
            }
            let side = sidePopup.titleOfSelectedItem ?? "BACKEND"
            let iter = iterField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            showNotice("正在通过轻舟 MCP 为 \(svc)（\(side)）建分支并绑定 I\(iter.isEmpty ? item.version : iter)…")
            let bridge = self.bridge, workspace = configuration.workspace
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result { () -> [String: Any] in
                    try bridge.ensureRunning(workspace: workspace)
                    var fields: [String: Any] = [
                        "id": item.id,
                        "service": svc,
                        "ownerSide": side,
                        "autoAddTask": true,
                        "bindIteration": true,
                    ]
                    if !iter.isEmpty { fields["iterationDate"] = iter }
                    let data = try bridge.request("prepareQingzhouBranch", fields: fields)
                    return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
                }
                DispatchQueue.main.async { [weak self] in
                    switch result {
                    case .success(let obj):
                        self?.showNotice((obj["message"] as? String) ?? "已通过轻舟 MCP 完成建分支并绑定迭代。")
                        self?.refresh(includeBridge: true)
                    case .failure(let error):
                        self?.showNotice(error.localizedDescription, warning: true)
                    }
                }
            }
        }
    }

    private func promptSkipDevDeploy(for item: Requirement) {
        let services = Array(Set((item.deliveryContext?.tasks ?? []).compactMap(\.application).filter { !$0.isEmpty })).sorted()
        let alert = NSAlert()
        alert.messageText = "轻舟跳过 dev 直发 test"
        alert.informativeText = "绕过故障或卡住的 dev 环境，直接调用轻舟 MCP 独立触发 test 构建部署。"
        alert.addButton(withTitle: "跳过 dev 发 test")
        alert.addButton(withTitle: "取消")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = services.first ?? ""
        field.placeholderString = services.isEmpty ? "服务名，如 erp-mall 或 som-web" : "可选：\(services.joined(separator: " / "))"
        alert.accessoryView = field
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn {
            let svc = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !svc.isEmpty else {
                showNotice("请输入要发测的轻舟服务名。", warning: true)
                return
            }
            showNotice("正在跳过 dev 触发 \(svc) 轻舟 test 发布…")
            let bridge = self.bridge, workspace = configuration.workspace
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result { () -> [String: Any] in
                    try bridge.ensureRunning(workspace: workspace)
                    let data = try bridge.request("deployQingzhouTest", fields: ["id": item.id, "service": svc, "skipDev": true, "skipMerge": false])
                    return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
                }
                DispatchQueue.main.async { [weak self] in
                    switch result {
                    case .success(let obj):
                        self?.showNotice((obj["message"] as? String) ?? "已触发跳过 dev 直发 test。")
                        self?.refresh(includeBridge: true)
                    case .failure(let error):
                        self?.showNotice(error.localizedDescription, warning: true)
                    }
                }
            }
        }
    }

    private func renderDagPipelineSection(_ item: Requirement) {
        guard let dag = item.dagSummary, dag.total > 0 else { return }
        let expanded = expandedDagPipeline.contains(item.id)
        let toggleBtn = ActionButton(expanded ? "收起 17 步" : "展开全部 \(dag.total) 步") { [weak self] in
            guard let self else { return }
            if self.expandedDagPipeline.contains(item.id) { self.expandedDagPipeline.remove(item.id) } else { self.expandedDagPipeline.insert(item.id) }
            self.render()
        }
        toggleBtn.isBordered = false; toggleBtn.contentTintColor = PanelStyle.blue
        addDocumentView(stack([
            sectionHeading("全栈流水线进度（\(dag.done)/\(dag.total)）", icon: "flowchart", color: PanelStyle.blue),
            spacer(),
            toggleBtn,
        ], horizontal: true))

        let body = stack(spacing: 8)
        let curName = dag.currentNodeName ?? "全部节点已完成"
        let curStage = dag.currentNodeStage.map { "阶段 \($0) · " } ?? ""
        let curStatus = dag.currentNodeStatus ?? "done"
        let statusColorVal: NSColor = curStatus == "done" ? PanelStyle.teal : (curStatus == "blocked_external" ? PanelStyle.red : (curStatus == "waiting_human" ? PanelStyle.amber : (curStatus == "running" ? PanelStyle.blue : .secondaryLabelColor)))
        let statusTextMap = ["pending": "待推进", "running": "进行中", "waiting_human": "待确认", "blocked_external": "外部阻塞", "done": "已完成", "skipped": "已跳过", "failed": "异常"]
        let headRow = stack([
            text("\(curStage)\(curName)", size: 12, weight: .semibold, color: PanelStyle.ink, lines: 2),
            spacer(),
            ColorBadge(statusTextMap[curStatus] ?? curStatus, color: statusColorVal, size: 10),
        ], horizontal: true, spacing: 6)
        body.addArrangedSubview(headRow)

        if let curKey = dag.currentNodeKey, let curNode = dag.nodes?.first(where: { $0.key == curKey }), let hint = curNode.gateHint, !hint.isEmpty {
            body.addArrangedSubview(text(hint, size: 11, color: .secondaryLabelColor, lines: 0))
        }

        if item.inIteration {
            var ops: [NSView] = []
            let runBtn = ActionButton("一键续推到 Qoder") { [weak self] in
                self?.dispatchDagToQoder(item, nodeKey: dag.currentNodeKey, copyOnly: false)
            }
            runBtn.accent(PanelStyle.blue, primary: true)
            runBtn.toolTip = "将当前步骤最新全栈提示词（含奥卡姆三文档、内置浏览器测前端硬门禁）直发 Qoder 原会话"
            ops.append(runBtn)

            let copyBtn = ActionButton("复制本步提示词") { [weak self] in
                self?.dispatchDagToQoder(item, nodeKey: dag.currentNodeKey, copyOnly: true)
            }
            copyBtn.chip(PanelStyle.violet, selected: false)
            ops.append(copyBtn)

            if dag.currentNodeSkippable == true, let curKey = dag.currentNodeKey, curStatus != "done", curStatus != "skipped" {
                let skipBtn = ActionButton("跳过此步") { [weak self] in
                    self?.updateDagNode(item, nodeKey: curKey, status: "skipped", evidence: "研发在 Mac 插件确认跳过方案逐项讲解，直通飞书设计/接口文档")
                }
                skipBtn.chip(PanelStyle.amber, selected: false)
                skipBtn.toolTip = "跳过方案逐项讲解，直接进入下一步写回飞书设计 & 接口文档"
                ops.append(skipBtn)
            }

            let syncMcpBtn = ActionButton("同步轻舟 MCP") { [weak self] in
                self?.syncQingzhouMcpAction(for: item)
            }
            syncMcpBtn.chip(PanelStyle.teal, selected: false)
            syncMcpBtn.toolTip = "通过轻舟 MCP 实时同步代码任务、需求分支、PRD 链接与负责人"
            ops.append(syncMcpBtn)

            let branchMcpBtn = ActionButton("MCP 建分支") { [weak self] in
                self?.promptPrepareQingzhouBranch(for: item)
            }
            branchMcpBtn.chip(PanelStyle.blue, selected: false)
            branchMcpBtn.toolTip = "通过轻舟 MCP 自动补齐任务、创建需求分支并绑定规划迭代（强制锚定版本号日期）"
            ops.append(branchMcpBtn)

            if (dag.currentNodeStage ?? 0) >= 4 {
                let skipDevBtn = ActionButton("跳过 dev 发 test") { [weak self] in
                    self?.promptSkipDevDeploy(for: item)
                }
                skipDevBtn.chip(PanelStyle.teal, selected: false)
                skipDevBtn.toolTip = "绕过 dev 故障，通过轻舟 MCP 直接触发独立 test 构建部署"
                ops.append(skipDevBtn)
            }
            ops.append(spacer())
            body.addArrangedSubview(stack(ops, horizontal: true, spacing: 6))
        }

        if expanded, let nodes = dag.nodes {
            let sep = NSBox(); sep.boxType = .separator; body.addArrangedSubview(sep)
            for node in nodes {
                let stLabel = statusTextMap[node.status] ?? node.status
                let stCol: NSColor = node.status == "done" ? PanelStyle.teal : (node.status == "waiting_human" ? PanelStyle.amber : (node.status == "running" ? PanelStyle.blue : .secondaryLabelColor))
                var rowItems: [NSView] = [
                    ColorBadge("S\(node.stage)", color: .secondaryLabelColor, size: 9),
                    text(node.shortName ?? node.name, size: 11, weight: .medium, color: PanelStyle.ink),
                    spacer(),
                ]
                if node.skippable == true && node.status != "done" && node.status != "skipped" {
                    let sBtn = ActionButton("跳过") { [weak self] in
                        self?.updateDagNode(item, nodeKey: node.key, status: "skipped", evidence: "研发在 Mac 插件跳过此步")
                    }
                    sBtn.isBordered = false; sBtn.contentTintColor = PanelStyle.amber; sBtn.font = .systemFont(ofSize: 10, weight: .medium)
                    rowItems.append(sBtn)
                }
                rowItems.append(ColorBadge(stLabel, color: stCol, size: 9))
                body.addArrangedSubview(stack(rowItems, horizontal: true, spacing: 6))
                if let ev = node.evidence, !ev.isEmpty {
                    let evLbl = text("   \(ev)", size: 10, color: .secondaryLabelColor, lines: 2)
                    evLbl.toolTip = ev
                    body.addArrangedSubview(evLbl)
                }
            }
        }
        fillWidth(body)
        addDocumentView(FrostedSurface(body, accent: PanelStyle.blue))
    }

    private func feishuDocColor(_ category: String?) -> NSColor {
        switch category {
        case "prd": return PanelStyle.blue
        case "design": return PanelStyle.teal
        case "api": return NSColor.systemCyan
        case "test": return PanelStyle.amber
        case "minutes": return PanelStyle.violet
        case "release": return PanelStyle.amber
        default: return .secondaryLabelColor
        }
    }

    private func formatLocalFileSize(_ bytes: Int?) -> String {
        let n = Double(bytes ?? 0)
        if n < 1024 { return "\(Int(n)) B" }
        if n < 1024 * 1024 { return String(format: "%.1f KB", n / 1024.0) }
        return String(format: "%.2f MB", n / (1024.0 * 1024.0))
    }

    private func renderDocsCenterSection(_ item: Requirement) {
        let feishuDocs = item.feishuDocs ?? []
        let localDocs = item.localDocs ?? []
        let legacyLinks = item.links ?? []
        let legacyLocal = item.localArtifacts ?? []

        if feishuDocs.isEmpty && localDocs.isEmpty && legacyLinks.isEmpty && legacyLocal.isEmpty {
            return
        }

        let summaryMeta = "飞书 \(feishuDocs.count) 篇 · 本地 \(localDocs.count) 份"
        addDocumentView(stack([
            sectionHeading("关联文档与本地产出", icon: "doc.text", color: PanelStyle.violet),
            spacer(),
            text(summaryMeta, size: 10, color: .secondaryLabelColor),
        ], horizontal: true))

        let cardBody = stack(spacing: 10)

        // 1. 飞书文档（点击直接跳转浏览器打开）
        if !feishuDocs.isEmpty {
            cardBody.addArrangedSubview(text("飞书文档（点击跳转 ↗）", size: 11, weight: .semibold, color: .secondaryLabelColor))
            for offset in stride(from: 0, to: feishuDocs.count, by: 2) {
                var pair: [NSView] = []
                for doc in feishuDocs[offset..<min(offset + 2, feishuDocs.count)] {
                    let badge = doc.badge ?? "飞书"
                    let btn = ActionButton("[\(badge)] \(doc.label) ↗") {
                        if let u = URL(string: doc.url) { NSWorkspace.shared.open(u) }
                    }
                    btn.accent(feishuDocColor(doc.category))
                    btn.lineBreakMode = .byTruncatingTail
                    btn.toolTip = "\(doc.label)\n来源：\(doc.source ?? "需求上下文")\n\(doc.url)"
                    btn.heightAnchor.constraint(equalToConstant: 30).isActive = true
                    btn.setContentHuggingPriority(.defaultLow, for: .horizontal)
                    pair.append(btn)
                }
                if pair.count == 1 { pair.append(NSView()) }
                let row = stack(pair, horizontal: true, spacing: 8); row.distribution = .fillEqually
                cardBody.addArrangedSubview(row)
            }
        } else if !legacyLinks.isEmpty {
            for offset in stride(from: 0, to: legacyLinks.count, by: 2) {
                var pair: [NSView] = legacyLinks[offset..<min(offset + 2, legacyLinks.count)].map { linkButton($0.name + " ↗", target: $0.url) }
                if pair.count == 1 { pair.append(NSView()) }
                let row = stack(pair, horizontal: true, spacing: 8); row.distribution = .fillEqually
                for v in pair { v.heightAnchor.constraint(equalToConstant: 30).isActive = true }
                cardBody.addArrangedSubview(row)
            }
        }

        // 2. 本地生成文档（核心 + 仓库设计 + 画板预览图置顶展示；其余过程文件可一键展开）
        if !localDocs.isEmpty {
            if !feishuDocs.isEmpty { let sep = NSBox(); sep.boxType = .separator; cardBody.addArrangedSubview(sep) }
            cardBody.addArrangedSubview(text("本地生成文档（点击弹窗查看全文 / 图片）", size: 11, weight: .semibold, color: .secondaryLabelColor))
            let primary = localDocs.filter { d in
                d.group == "core" || d.group == "worktree" || (d.group == "feishu_assets" && d.kind == "image")
            }
            let extra = localDocs.filter { d in
                !(d.group == "core" || d.group == "worktree" || (d.group == "feishu_assets" && d.kind == "image"))
            }

            let addLocalGrid: ([LocalDocItem]) -> Void = { list in
                for offset in stride(from: 0, to: list.count, by: 2) {
                    var pair: [NSView] = []
                    for doc in list[offset..<min(offset + 2, list.count)] {
                        let tag = doc.kind == "image" ? "IMG" : (doc.group == "worktree" ? (doc.repo ?? "REPO") : (doc.ext?.replacingOccurrences(of: ".", with: "").uppercased() ?? "DOC"))
                        let label = doc.title ?? doc.name
                        let btn = ActionButton("[\(tag)] \(label) (\(self.formatLocalFileSize(doc.size)))") { [weak self] in
                            self?.openLocalDocPreview(item: item, doc: doc)
                        }
                        let tint: NSColor = doc.kind == "image" ? PanelStyle.violet : (doc.group == "worktree" ? PanelStyle.teal : PanelStyle.blue)
                        btn.accent(tint)
                        btn.lineBreakMode = .byTruncatingTail
                        btn.toolTip = "\(label)\n\(doc.relPath ?? doc.name)\n点击在线查看全文"
                        btn.heightAnchor.constraint(equalToConstant: 30).isActive = true
                        btn.setContentHuggingPriority(.defaultLow, for: .horizontal)
                        pair.append(btn)
                    }
                    if pair.count == 1 { pair.append(NSView()) }
                    let row = stack(pair, horizontal: true, spacing: 8); row.distribution = .fillEqually
                    cardBody.addArrangedSubview(row)
                }
            }

            if !primary.isEmpty {
                addLocalGrid(primary)
            } else {
                cardBody.addArrangedSubview(text("尚未生成核心交付文档，可展开下方查看过程/迭代共享文档。", size: 11, color: .secondaryLabelColor))
            }

            if !extra.isEmpty {
                let isExtraOpen = expandedExtraDocs.contains(item.id)
                let extraBtn = ActionButton(isExtraOpen ? "收起其余 \(extra.count) 份过程文件与源稿" : "展开其余 \(extra.count) 份过程文件、Mermaid 源码与迭代共享文档") { [weak self] in
                    guard let self else { return }
                    if self.expandedExtraDocs.contains(item.id) { self.expandedExtraDocs.remove(item.id) } else { self.expandedExtraDocs.insert(item.id) }
                    self.render()
                }
                extraBtn.isBordered = false; extraBtn.contentTintColor = .secondaryLabelColor; extraBtn.font = .systemFont(ofSize: 11, weight: .medium)
                cardBody.addArrangedSubview(stack([extraBtn, spacer()], horizontal: true))
                if isExtraOpen { addLocalGrid(extra) }
            }
        } else if !legacyLocal.isEmpty {
            for file in legacyLocal {
                let btn = ActionButton(file.name + " ↗") {
                    guard file.path.hasPrefix(self.configuration.workspace + "/") || file.path.hasPrefix(NSHomeDirectory() + "/") else { return }
                    NSWorkspace.shared.open(URL(fileURLWithPath: file.path))
                }
                btn.accent(PanelStyle.violet); btn.toolTip = file.path
                cardBody.addArrangedSubview(btn)
            }
        }

        fillWidth(cardBody)
        addDocumentView(FrostedSurface(cardBody, accent: PanelStyle.violet))
    }

    private func openLocalDocPreview(item: Requirement, doc: LocalDocItem) {
        if doc.kind == "binary", let path = doc.path {
            NSWorkspace.shared.open(URL(fileURLWithPath: path))
            return
        }
        if doc.kind == "image", let path = doc.path, let image = NSImage(contentsOfFile: path) {
            presentLocalDocWindow(title: doc.title ?? doc.name, subtitle: "\(doc.relPath ?? doc.name) · \(formatLocalFileSize(doc.size))", path: path, content: nil, image: image)
            return
        }
        showNotice("正在读取本地文档 \(doc.name)…")
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> [String: Any] in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("readLocalDoc", fields: ["id": item.id, "key": doc.key])
                return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let obj):
                    let content = obj["content"] as? String ?? ""
                    let fullPath = (obj["path"] as? String) ?? doc.path ?? ""
                    let truncated = (obj["truncated"] as? Bool) == true
                    let sub = "\(doc.relPath ?? doc.name) · \(self.formatLocalFileSize(doc.size))\(truncated ? " · 已截断前 512KB" : "")"
                    self.presentLocalDocWindow(title: doc.title ?? doc.name, subtitle: sub, path: fullPath, content: content, image: nil)
                case .failure(let error):
                    self.showNotice(error.localizedDescription, warning: true)
                }
            }
        }
    }

    private func presentLocalDocWindow(title: String, subtitle: String, path: String, content: String?, image: NSImage?) {
        docPreviewWindow?.close()
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 860, height: 640),
            styleMask: [.titled, .closable, .resizable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        win.title = title
        win.center()
        win.isReleasedWhenClosed = false

        let container = NSView(frame: win.contentView?.bounds ?? NSRect(x: 0, y: 0, width: 860, height: 640))
        container.autoresizingMask = [.width, .height]

        let header = NSStackView()
        header.orientation = .horizontal
        header.alignment = .centerY
        header.spacing = 8
        header.translatesAutoresizingMaskIntoConstraints = false

        let metaLbl = text(subtitle, size: 11, color: .secondaryLabelColor)
        metaLbl.lineBreakMode = .byTruncatingMiddle
        header.addArrangedSubview(metaLbl)
        header.addArrangedSubview(spacer())

        if let textContent = content, !textContent.isEmpty {
            let copyAllBtn = ActionButton("复制全文") { [weak self] in
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(textContent, forType: .string)
                self?.showNotice("已复制文档完整内容。")
            }
            copyAllBtn.chip(PanelStyle.blue, selected: false)
            header.addArrangedSubview(copyAllBtn)
        }
        if !path.isEmpty {
            let copyPathBtn = ActionButton("复制路径") { [weak self] in
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(path, forType: .string)
                self?.showNotice("已复制本地路径：\(path)")
            }
            copyPathBtn.chip(.secondaryLabelColor, selected: false)
            header.addArrangedSubview(copyPathBtn)

            let openExtBtn = ActionButton("默认打开 ↗") {
                NSWorkspace.shared.open(URL(fileURLWithPath: path))
            }
            openExtBtn.chip(PanelStyle.teal, selected: false)
            header.addArrangedSubview(openExtBtn)

            let finderBtn = ActionButton("Finder") {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            }
            finderBtn.chip(.secondaryLabelColor, selected: false)
            header.addArrangedSubview(finderBtn)
        }

        container.addSubview(header)

        let contentView: NSView
        if let img = image {
            let scrollView = NSScrollView()
            scrollView.hasVerticalScroller = true
            scrollView.hasHorizontalScroller = true
            scrollView.borderType = .bezelBorder
            let imgView = NSImageView(frame: NSRect(origin: .zero, size: img.size))
            imgView.image = img
            imgView.imageScaling = .scaleProportionallyDown
            scrollView.documentView = imgView
            contentView = scrollView
        } else {
            let scrollView = NSScrollView()
            scrollView.hasVerticalScroller = true
            scrollView.borderType = .bezelBorder
            let textView = NSTextView(frame: NSRect(x: 0, y: 0, width: 820, height: 560))
            textView.isEditable = false
            textView.isSelectable = true
            textView.font = .monospacedSystemFont(ofSize: 12.5, weight: .regular)
            textView.textContainerInset = NSSize(width: 14, height: 14)
            textView.string = content ?? "（文档为空）"
            textView.autoresizingMask = [.width]
            textView.textContainer?.widthTracksTextView = true
            scrollView.documentView = textView
            contentView = scrollView
        }
        contentView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(contentView)

        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: container.topAnchor, constant: 12),
            header.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
            header.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
            contentView.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 10),
            contentView.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
            contentView.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
            contentView.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -14),
        ])

        win.contentView = container
        docPreviewWindow = win
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
    }

    private func renderPrdReviewSection(_ item: Requirement) {
        let prd = item.prdReview
        let sum = prd?.summary
        let unreplied = sum?.unreplied ?? 0
        let pmReplied = sum?.pmReplied ?? 0
        let resolved = sum?.resolved ?? 0
        let passedNoIssues = prd?.verdict == "passed_no_issues" && (sum?.total ?? 0) == 0
        let prdUrl = item.effectivePrdUrl
        let pmName = item.effectivePmName
        let accent: NSColor = passedNoIssues ? PanelStyle.teal : (pmReplied > 0 ? PanelStyle.amber : (unreplied > 0 ? PanelStyle.blue : PanelStyle.teal))

        var headViews: [NSView] = [sectionHeading("PRD 点对点评论预审", icon: "text.bubble.fill", color: accent), spacer()]
        if passedNoIssues {
            headViews.append(ColorBadge("无问题 · 已放行", color: PanelStyle.teal, size: 9))
        }
        if let url = prdUrl, !url.isEmpty {
            let link = ActionButton("打开 PRD ↗") {
                if let target = URL(string: url) { NSWorkspace.shared.open(target) }
            }
            link.isBordered = false; link.contentTintColor = PanelStyle.blue; link.font = .systemFont(ofSize: 11, weight: .medium)
            headViews.append(link)
        }
        addDocumentView(stack(headViews, horizontal: true, spacing: 6))

        let body = stack(spacing: 8)
        let pmText = (pmName?.isEmpty == false) ? "产研评审产品：\(pmName!)\((prd?.pmOpenId?.isEmpty == false) ? " ✓" : "")" : "产品：待同步"
        let groupText = (prd?.chatId?.isEmpty == false) ? " · 已建预审群" : ""
        let syncText = prd?.lastSyncedAt.map { " · 同步于 \(compactTimestamp($0))" } ?? ""
        body.addArrangedSubview(text("\(pmText)\(groupText)\(syncText)", size: 11, color: .secondaryLabelColor, lines: 0))

        if passedNoIssues {
            let note = (prd?.verdictNote?.isEmpty == false) ? prd!.verdictNote! : "PRD 预审无问题，无需评论或拉群，已直接放行。"
            body.addArrangedSubview(text("✓ \(note)", size: 11, weight: .medium, color: PanelStyle.teal, lines: 0))
            fillWidth(body)
            addDocumentView(FrostedSurface(body, accent: accent, inset: 12))
            return
        }

        let kpiRow = stack([
            ColorBadge("待回复 \(unreplied)", color: unreplied > 0 ? PanelStyle.red : .secondaryLabelColor, size: 10),
            ColorBadge("产品已回复·待二次确认 \(pmReplied)", color: pmReplied > 0 ? PanelStyle.amber : .secondaryLabelColor, size: 10),
            ColorBadge("已解决 \(resolved)", color: resolved > 0 ? PanelStyle.teal : .secondaryLabelColor, size: 10),
            spacer(),
        ], horizontal: true, spacing: 6)
        body.addArrangedSubview(kpiRow)

        let syncBtn = ActionButton("同步评论进度") { [weak self] in self?.syncPrdCommentsAction(for: item) }
        syncBtn.chip(PanelStyle.teal, selected: false)
        let aiBtn = ActionButton("复制AI预审指令") { [weak self] in self?.copyPrdAiPrompt(for: item) }
        aiBtn.chip(.secondaryLabelColor, selected: false)
        body.addArrangedSubview(stack([syncBtn, aiBtn, spacer()], horizontal: true, spacing: 6))

        let comments = prd?.comments ?? []
        if comments.isEmpty {
            let emptyMsg = (prdUrl?.isEmpty == false)
                ? "AI 预审发现问题时会自动打点对点评论并拉群 @产品；若无问题则直接标记放行。"
                : "尚未同步到飞书 PRD 链接，点击刷新需求后自动拉取。"
            body.addArrangedSubview(text(emptyMsg, size: 11, color: .secondaryLabelColor, lines: 0))
        } else {
            for c in comments.prefix(8) {
                let isWhole = (c.isWhole == true)
                let state = c.state ?? (isWhole ? "info" : (c.isSolved == true ? "resolved" : "unreplied"))
                let stColor: NSColor = isWhole
                    ? .secondaryLabelColor
                    : (state == "resolved" ? PanelStyle.teal : (state == "pm_replied" ? PanelStyle.amber : PanelStyle.red))
                let stText = isWhole
                    ? (state == "resolved" ? "全文评论·已解决" : "全文评论·仅展示")
                    : (state == "resolved" ? "已解决" : (state == "pm_replied" ? "产品已回复·待确认" : "待产品回复"))
                let itemStack = stack(spacing: 4)
                var cHead: [NSView] = [
                    ColorBadge(c.tag?.isEmpty == false ? c.tag! : (isWhole ? "全文评论" : "点对点评论"), color: stColor, size: 9),
                    text(stText, size: 10, weight: .semibold, color: stColor),
                    spacer(),
                ]
                if !isWhole && state != "resolved" {
                    let solveBtn = ActionButton("✓ 二次确认解决") { [weak self] in
                        self?.resolvePrdCommentAction(for: item, commentId: c.commentId, isWhole: false)
                    }
                    solveBtn.chip(PanelStyle.teal, selected: state == "pm_replied")
                    solveBtn.font = .systemFont(ofSize: 10, weight: .semibold)
                    cHead.append(solveBtn)
                }
                itemStack.addArrangedSubview(stack(cHead, horizontal: true, spacing: 6))
                if let quote = c.quote, !quote.isEmpty {
                    itemStack.addArrangedSubview(text("“\(quote)”", size: 10, color: .secondaryLabelColor, lines: 2))
                }
                if let content = c.content, !content.isEmpty {
                    itemStack.addArrangedSubview(text(content, size: 11, color: PanelStyle.ink, lines: 3))
                }
                if let replyText = c.latestReply?.text, !replyText.isEmpty {
                    let who = (c.latestReply?.userName?.isEmpty == false) ? c.latestReply!.userName! : "产品回复"
                    itemStack.addArrangedSubview(text("↳ \(who)：\(replyText)", size: 11, weight: .medium, color: PanelStyle.blue, lines: 3))
                }
                fillWidth(itemStack)
                body.addArrangedSubview(FrostedSurface(itemStack, accent: stColor, inset: 8))
            }
        }

        fillWidth(body)
        addDocumentView(FrostedSurface(body, accent: accent, inset: 12))
    }

    private func promptBindPrdReview(for item: Requirement) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "绑定飞书 PRD 与对应产品"
        alert.informativeText = "绑定后支持同步局部评论进度、打点对点评论以及一键建群 @产品。"
        let (r1, urlField) = makeLabeledField(label: "飞书 PRD 文档链接（/wiki/ 或 /docx/）", initial: item.prdReview?.prdUrl, placeholder: "https://gaor4awyz1u.feishu.cn/wiki/...")
        let (r2, pmField) = makeLabeledField(label: "对应产品姓名（自动查飞书 open_id）", initial: item.prdReview?.pmName, placeholder: "如：林晓峰")
        let accessory = stack([r1, r2], spacing: 8)
        accessory.frame = NSRect(x: 0, y: 0, width: 340, height: 110)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "保存绑定")
        alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let prdUrl = urlField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let pmName = pmField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        runPrdBridgeAction("savePrdReview", fields: ["id": item.id, "prdUrl": prdUrl, "pmName": pmName], pendingNotice: "正在保存并解析产品通讯录…")
    }

    private func syncPrdCommentsAction(for item: Requirement) {
        if item.effectivePrdUrl?.isEmpty ?? true {
            promptBindPrdReview(for: item)
            return
        }
        runPrdBridgeAction("syncPrdComments", fields: ["id": item.id], pendingNotice: "正在同步飞书 PRD 评论与回复进度…")
    }

    private func promptAddPrdComment(for item: Requirement) {
        if item.prdReview?.prdUrl?.isEmpty ?? true {
            showNotice("请先点击「绑定PRD/产品」录入飞书 PRD 链接。", warning: true)
            return
        }
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "添加 PRD 点对点评论"
        alert.informativeText = "填入原文片段可精准锚定到对应行（局部划词评论），格式自动规范为【分类】描述 + 建议。"
        let (r1, tagField) = makeLabeledField(label: "问题分类标签", initial: "【待确认·口径不一致】", placeholder: "【出参缺关键字段】")
        let (r2, quoteField) = makeLabeledField(label: "PRD 原文行/划词片段（锚定位置）", initial: nil, placeholder: "如：货补消耗优先级引擎（8级）")
        let (r3, probField) = makeLabeledField(label: "准确问题描述", initial: nil, placeholder: "说明缺失字段或前后矛盾点")
        let (r4, sugField) = makeLabeledField(label: "明确建议方案", initial: nil, placeholder: "给出可执行建议或默认值")
        let accessory = stack([r1, r2, r3, r4], spacing: 8)
        accessory.frame = NSRect(x: 0, y: 0, width: 360, height: 215)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "提交评论")
        alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let problem = probField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !problem.isEmpty else { showNotice("请先填写准确问题描述。", warning: true); return }
        runPrdBridgeAction("addPrdComment", fields: [
            "id": item.id,
            "tag": tagField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "quote": quoteField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "problem": problem,
            "suggestion": sugField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "mentionPm": true,
        ], pendingNotice: "正在向飞书 PRD 提交点对点评论…")
    }

    private func resolvePrdCommentAction(for item: Requirement, commentId: String, isWhole: Bool) {
        let note = isWhole ? "" : "研发已二次确认，按此口径落地。"
        runPrdBridgeAction("resolvePrdComment", fields: ["id": item.id, "commentId": commentId, "confirmNote": note], pendingNotice: "正在标记该条 PRD 评论已二次确认解决…")
    }

    private func copyPrdAiPrompt(for item: Requirement) {
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> String in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("prdAiPrompt", fields: ["id": item.id])
                let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
                return obj?["prompt"] as? String ?? ""
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let prompt) where !prompt.isEmpty:
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(prompt, forType: .string)
                    let msg = "已复制 AI 点对点 PRD 预审指令，可直接粘贴给 Antigravity / Qoder。"
                    self.showNotice(msg); FloatingToast.show(msg)
                case .success:
                    self.showNotice("生成 AI 预审指令失败。", warning: true)
                case .failure(let error):
                    self.showNotice("生成 AI 预审指令失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    private func notifyPrdPmAction(for item: Requirement) {
        if item.prdReview?.prdUrl?.isEmpty ?? true || item.prdReview?.pmName?.isEmpty ?? true {
            showNotice("请先绑定飞书 PRD 链接和对应产品姓名。", warning: true)
            promptBindPrdReview(for: item)
            return
        }
        let bridge = self.bridge, workspace = configuration.workspace
        showNotice("正在准备拉群与 @产品 消息预览…")
        DispatchQueue.global(qos: .userInitiated).async {
            let previewResult = Result { () -> [String: Any] in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("notifyPrdPm", fields: ["id": item.id, "dryRun": true])
                return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch previewResult {
                case .failure(let error):
                    self.showNotice("准备拉群预览失败：\(error.localizedDescription)", warning: true)
                case .success(let preview):
                    let pmName = preview["pmName"] as? String ?? (item.prdReview?.pmName ?? "产品")
                    let chatName = preview["chatName"] as? String ?? "PRD预审群"
                    let willCreate = preview["willCreateGroup"] as? Bool ?? false
                    let msgText = preview["messageText"] as? String ?? ""
                    let alert = NSAlert()
                    alert.alertStyle = .informational
                    alert.messageText = willCreate ? "确认新建飞书群并 @\(pmName)？" : "确认在群「\(chatName)」中 @\(pmName)？"
                    alert.informativeText = msgText
                    alert.addButton(withTitle: "确认发送")
                    alert.addButton(withTitle: "取消")
                    guard alert.runModal() == .alertFirstButtonReturn else { return }
                    self.runPrdBridgeAction("notifyPrdPm", fields: ["id": item.id, "dryRun": false], pendingNotice: "正在飞书拉群并 @\(pmName)…")
                }
            }
        }
    }

    private func runPrdBridgeAction(_ action: String, fields: [String: Any], pendingNotice: String) {
        showNotice(pendingNotice)
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> String in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request(action, fields: fields)
                let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                return obj?["message"] as? String ?? "操作已完成"
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let msg):
                    self.refresh(includeBridge: true)
                    self.showNotice(msg)
                    FloatingToast.show(msg)
                case .failure(let error):
                    self.showNotice("PRD 预审操作失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    private func deliveryProfileBar(for item: Requirement) -> NSView {
        let mode = item.effectiveDeliveryMode
        let surfaces = item.effectiveSurfaces
        let modeItems: [(String, String)] = [("fullstack", "全栈"), ("backend", "纯后端"), ("frontend", "纯前端")]
        var rowViews: [NSView] = [text("形态", size: 10, weight: .medium, color: .secondaryLabelColor)]
        for (key, label) in modeItems {
            let btn = ActionButton(label) { [weak self] in
                self?.updateDeliveryProfile(for: item, deliveryMode: key, surfaces: nil)
            }
            btn.chip(key == "frontend" ? PanelStyle.violet : PanelStyle.blue, selected: mode == key)
            btn.font = .systemFont(ofSize: 10, weight: mode == key ? .semibold : .medium)
            rowViews.append(btn)
        }
        rowViews.append(text("端", size: 10, weight: .medium, color: .secondaryLabelColor))
        let surfaceItems: [(String, Bool)] = [("Java", surfaces.java), ("PC", surfaces.pc), ("APP", surfaces.rn)]
        for (label, enabled) in surfaceItems {
            let btn = ActionButton(enabled ? "✓ \(label)" : label) { [weak self] in
                let nextApp = label == "APP" ? !surfaces.rn : surfaces.rn
                let next: [String: Bool] = [
                    "java": label == "Java" ? !surfaces.java : surfaces.java,
                    "pc": label == "PC" ? !surfaces.pc : surfaces.pc,
                    "rn": nextApp,
                    "app": nextApp,
                ]
                self?.updateDeliveryProfile(for: item, deliveryMode: nil, surfaces: next)
            }
            btn.chip(PanelStyle.teal, selected: enabled)
            btn.font = .systemFont(ofSize: 10, weight: enabled ? .semibold : .medium)
            rowViews.append(btn)
        }
        rowViews.append(spacer())
        return stack(rowViews, horizontal: true, spacing: 5)
    }

    private func updateDeliveryProfile(for item: Requirement, deliveryMode: String?, surfaces: [String: Bool]?) {
        var fields: [String: Any] = ["id": item.id]
        if let deliveryMode { fields["deliveryMode"] = deliveryMode }
        if let surfaces { fields["surfaces"] = surfaces }
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> String in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("setDeliveryProfile", fields: fields)
                if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let msg = obj["message"] as? String {
                    return msg
                }
                return "已更新全栈交付形态"
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let msg):
                    self.refresh(includeBridge: true)
                    self.showNotice(msg)
                    FloatingToast.show(msg)
                case .failure(let error):
                    self.showNotice("更新交付形态失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    @objc func openWebV2() {
        if let url = URL(string: "http://127.0.0.1:4318/") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc func syncRequirements() {
        refresh(includeBridge: true)
        performBridgeAction("refreshRequirements", success: "正在通过轻舟 MCP / Meegle 同步需求列表…")
    }
    @objc func runManualSelfUpdate() { triggerSelfUpdate(force: false) }
    @objc func runForceSelfUpdate() { triggerSelfUpdate(force: true) }

    private func updateSelfUpdateButtonUI() {
        let running = updatingWorkbench || selfUpdateStatus?.status == "running"
        updateWorkbenchButton.title = running ? "更新中…" : "一键更新"
        updateWorkbenchButton.isEnabled = !running
        updateWorkbenchButton.chip(running ? PanelStyle.amber : PanelStyle.teal, selected: running)
        updateWorkbenchButton.invalidateIntrinsicContentSize()
    }

    private func readLocalSelfUpdateStatus() -> SelfUpdateStatus? {
        let path = configuration.workspace + "/.local/menu-bar/update-status.json"
        guard let data = FileManager.default.contents(atPath: path) else { return nil }
        return try? JSONDecoder().decode(SelfUpdateStatus.self, from: data)
    }

    private func startSelfUpdatePolling() {
        selfUpdatePollTimer?.invalidate()
        selfUpdatePollTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let local = self.readLocalSelfUpdateStatus() {
                    self.applySelfUpdateStatus(local, fromPoll: true)
                }
            }
        }
    }

    private func applySelfUpdateStatus(_ status: SelfUpdateStatus, fromPoll: Bool) {
        selfUpdateStatus = status
        if status.status == "running" {
            updatingWorkbench = true
            updateSelfUpdateButtonUI()
            if let msg = status.message, !msg.isEmpty { showNotice(msg) }
            if selfUpdatePollTimer == nil { startSelfUpdatePolling() }
            return
        }
        let wasUpdating = updatingWorkbench
        updatingWorkbench = false
        selfUpdatePollTimer?.invalidate()
        selfUpdatePollTimer = nil
        updateSelfUpdateButtonUI()

        guard let finishedAt = status.finishedAt, finishedAt != lastNotifiedUpdateFinishedAt else { return }
        let isRecent: Bool = {
            let parser = ISO8601DateFormatter()
            parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let plain = ISO8601DateFormatter()
            guard let date = parser.date(from: finishedAt) ?? plain.date(from: finishedAt) else { return false }
            return Date().timeIntervalSince(date) <= 90
        }()
        guard fromPoll || wasUpdating || isRecent else {
            lastNotifiedUpdateFinishedAt = finishedAt
            return
        }
        lastNotifiedUpdateFinishedAt = finishedAt
        let msg = status.message ?? (status.status == "succeeded" ? "工作台已更新至最新版本。" : "工作台更新未完成。")
        let isWarn = status.status == "failed"
        showNotice(msg, warning: isWarn)
        if status.status == "succeeded" {
            FloatingToast.show(msg, duration: 3.2)
            refresh(includeBridge: true, allowBridgeRecovery: true)
        }
    }

    func triggerSelfUpdate(force: Bool = false) {
        guard !updatingWorkbench else { return }
        updatingWorkbench = true
        updateSelfUpdateButtonUI()
        showNotice(force ? "正在启动强制重编与更新工作台…" : "正在拉取最新代码并更新工作台…")
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> SelfUpdateStartResponse in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("runSelfUpdate", fields: ["force": force])
                return try JSONDecoder().decode(SelfUpdateStartResponse.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let resp):
                    if resp.upToDate == true {
                        self.updatingWorkbench = false
                        self.updateSelfUpdateButtonUI()
                        self.showNotice(resp.message ?? "当前已是最新版本，无需更新。")
                    } else if resp.accepted == true || resp.alreadyRunning == true {
                        if let st = resp.status {
                            self.selfUpdateStatus = st
                            if let finished = st.finishedAt { self.lastNotifiedUpdateFinishedAt = finished }
                        }
                        self.showNotice(resp.message ?? "正在后台更新工作台，完成后将自动重启…")
                        self.startSelfUpdatePolling()
                    } else {
                        self.updatingWorkbench = false
                        self.updateSelfUpdateButtonUI()
                        self.showNotice(resp.message ?? "未启动更新。", warning: true)
                    }
                case .failure(let error):
                    self.updatingWorkbench = false
                    self.updateSelfUpdateButtonUI()
                    self.showNotice("一键更新失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }
    @objc func openGatewayUsage() {
        let profilePath = URL(fileURLWithPath: configuration.workspace).appendingPathComponent(".local/profile.json").path
        if let data = FileManager.default.contents(atPath: profilePath),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let origin = obj["gatewayOrigin"] as? String, !origin.isEmpty,
           let url = URL(string: origin.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/usage") {
            NSWorkspace.shared.open(url)
            return
        }
        showNotice("未在 .local/profile.json 中配置第三方网关地址（使用 Qoder 时无需配置网关）。")
    }
    @objc func checkClient() {
        performBridgeAction("checkClient", fields: ["client": activeClient.rawValue], success: "\(activeClient.displayName) 连接已核对。")
    }
    @objc func toggleAutoComposePermission() {
        UserDefaults.standard.set(false, forKey: "dismissedAutoComposeGuide")
        if AXIsProcessTrusted() {
            showNotice("辅助功能已对当前版本生效：在 Antigravity / Qoder 点击「创建会话」将自动 ⌘N 新建并 ⌘V 预填。")
            return
        }
        requestAccessibilityPermissionPrompt()
        showNotice("当前版本未获辅助功能生效：若列表中已有「迭代工作台」，请点减号移除后重新添加并重启工作台。", warning: true)
    }
    func performBridgeAction(_ action: String, fields: [String: String] = [:], success: String) {
        showNotice(action == "checkClient" ? "正在检查 \(activeClient.displayName) 连接…" : "正在读取飞书需求…")
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .utility).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request(action, fields: fields)
            }
            DispatchQueue.main.async { [weak self] in
                switch result {
                case .success(let data):
                    let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
                    self?.showNotice(message ?? success)
                    self?.refresh(includeBridge: true)
                case .failure(let error): self?.showNotice(error.localizedDescription, warning: true)
                }
            }
        }
    }
    @objc func recoverBridge() {
        if activeClient != .codex {
            showNotice("正在启动本地执行桥（\(activeClient.displayName)）…")
            let bridge = self.bridge, workspace = configuration.workspace
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result<Void, Error> { () -> Void in
                    try bridge.ensureRunning(workspace: workspace)
                }
                DispatchQueue.main.async { [weak self] in
                    switch result {
                    case .success:
                        self?.showNotice("本地执行桥已恢复，可继续使用 \(self?.activeClient.displayName ?? "客户端")。")
                        self?.refresh(includeBridge: true)
                    case .failure(let error):
                        self?.showNotice(error.localizedDescription, warning: true)
                    }
                }
            }
            return
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("请启动迭代工作台的菜单栏执行桥，运行 \(configuration.workspace)/scripts/start-menubar-agent.sh，并保持在本会话管理的进程中。无需启动网页。", forType: .string)
        openThread(configuration.callerThreadId, client: .codex)
        showNotice("已复制恢复指令，在打开的 Codex 工作台原会话粘贴发送即可。")
    }
    // MARK: - Release Prep, Prod Verify, Manual Close, Release Overview & Worktree Cleanup

    func openReleaseOverview() {
        rightMode = .releaseOverview
        rightScroll.contentView.scroll(to: .zero)
        loadReleaseSummary()
        render()
    }

    // MARK: - Iteration 90h Auto-Schedule & Dedicated Schedule Session

    func openScheduleView() {
        rightMode = .schedule
        scheduleInputVersion = nil
        rightScroll.contentView.scroll(to: .zero)
        render()
    }

    func resolvedScheduleVersion() -> String? {
        if let v = iterationSelection.version, v != "all", !v.isEmpty { return v }
        return Set(items.filter(\.inIteration).flatMap(\.allVersions)).sorted().last
    }

    func isEditingScheduleField() -> Bool {
        guard let editor = view.window?.firstResponder as? NSTextView else { return false }
        let delegateView = editor.delegate as? NSView
        return delegateView === scheduleStartField || delegateView === scheduleEndField || delegateView === scheduleExcludeField || delegateView === scheduleHoursField
    }

    private func defaultScheduleDates(for version: String) -> (start: String, end: String) {
        let fmt = DateFormatter(); fmt.dateFormat = "yyyy-MM-dd"
        let today = Date()
        let startStr = fmt.string(from: today)
        if version.count == 8 {
            let y = version.prefix(4)
            let m = version.dropFirst(4).prefix(2)
            let d = version.dropFirst(6).prefix(2)
            let candidate = "\(y)-\(m)-\(d)"
            if let endDate = fmt.date(from: candidate), endDate >= today {
                return (startStr, candidate)
            }
        }
        let fallbackEnd = Calendar.current.date(byAdding: .day, value: 14, to: today) ?? today
        return (startStr, fmt.string(from: fallbackEnd))
    }

    private func syncScheduleInputFields(for version: String) {
        guard scheduleInputVersion != version else { return }
        scheduleInputVersion = version
        if let existing = iterationSchedules[version] {
            scheduleStartField.stringValue = existing.startDate
            scheduleEndField.stringValue = existing.endDate
            let excludeText = existing.excludedDatesInput ?? existing.excludedDates?.joined(separator: ", ") ?? ""
            scheduleExcludeField.stringValue = excludeText
            scheduleHoursField.stringValue = formatDaysValue(existing.effectiveDays)
        } else {
            let defaults = defaultScheduleDates(for: version)
            scheduleStartField.stringValue = defaults.start
            scheduleEndField.stringValue = defaults.end
            scheduleExcludeField.stringValue = ""
            scheduleHoursField.stringValue = "11.25"
        }
    }

    private func formatDaysValue(_ value: Double) -> String {
        let rounded = (value * 100).rounded() / 100
        if rounded == floor(rounded) { return "\(Int(rounded))" }
        if (rounded * 10).rounded() == rounded * 10 { return String(format: "%.1f", rounded) }
        return String(format: "%.2f", rounded)
    }

    private func formatDays(_ value: Double) -> String {
        "\(formatDaysValue(value))天"
    }

    private func formatHours(_ value: Double) -> String {
        let rounded = (value * 10).rounded() / 10
        if rounded == floor(rounded) { return "\(Int(rounded))h" }
        return String(format: "%.1fh", rounded)
    }

    func renderScheduleView() {
        guard let version = resolvedScheduleVersion() else {
            let box = stack([text("当前暂无可用迭代，请先在首页同步飞书需求。", size: 12, color: .secondaryLabelColor, lines: 0)], spacing: 6)
            fillWidth(box)
            addDocumentView(FrostedSurface(box, accent: PanelStyle.amber, inset: 14))
            return
        }
        syncScheduleInputFields(for: version)
        let record = iterationSchedules[version]

        addDocumentView(stack([
            sectionHeading("SOM-\(version) 自动排期", icon: "calendar.badge.clock", color: PanelStyle.teal),
            spacer(),
            ColorBadge("仅排本人负责节点", color: PanelStyle.blue, size: 9),
        ], horizontal: true, spacing: 6))

        // Card 1: Date Range & 人天 Input Form
        let formBody = stack(spacing: 8)
        formBody.addArrangedSubview(text("按飞书项目「人天」维度排期（默认 11.25 人天 = 90 小时，支持 0.x 小数），自动跳过周末与排除日期，并将「前后端接口联调」「冒烟测试」固定排在最后 2–3 个工作日。", size: 11, color: .secondaryLabelColor, lines: 0))

        for (field, placeholder, width) in [
            (scheduleStartField, "YYYY-MM-DD", CGFloat(104)),
            (scheduleEndField, "YYYY-MM-DD", CGFloat(104)),
            (scheduleHoursField, "11.25", CGFloat(58)),
        ] {
            field.controlSize = .small
            field.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
            field.placeholderString = placeholder
            field.isBezeled = true; field.bezelStyle = .roundedBezel
            field.translatesAutoresizingMaskIntoConstraints = false
            field.constraints.filter { $0.firstAttribute == .width }.forEach { $0.isActive = false }
            field.widthAnchor.constraint(equalToConstant: width).isActive = true
        }
        scheduleHoursField.toolTip = "本迭代目标总估分（单位：人天；默认 11.25 人天 = 90 小时，按 8h/天折算）"

        let inputRow = stack([
            text("开始", size: 11, weight: .medium, color: .secondaryLabelColor),
            scheduleStartField,
            text("结束", size: 11, weight: .medium, color: .secondaryLabelColor),
            scheduleEndField,
            text("人天", size: 11, weight: .medium, color: .secondaryLabelColor),
            scheduleHoursField,
            spacer(),
        ], horizontal: true, spacing: 5)
        formBody.addArrangedSubview(inputRow)

        scheduleExcludeField.controlSize = .small
        scheduleExcludeField.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        scheduleExcludeField.placeholderString = "休息/请假日，如 12-08, 12-10~12-11（自动跳过周末，可留空）"
        scheduleExcludeField.isBezeled = true; scheduleExcludeField.bezelStyle = .roundedBezel
        scheduleExcludeField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        scheduleExcludeField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scheduleExcludeField.toolTip = "支持单日（2026-12-08 或 12-08）及区间（12-10~12-11），逗号或空格分隔"
        let excludeLabel = text("排除", size: 11, weight: .medium, color: .secondaryLabelColor)
        excludeLabel.setContentHuggingPriority(.required, for: .horizontal)
        formBody.addArrangedSubview(stack([excludeLabel, scheduleExcludeField], horizontal: true, spacing: 6))

        let previewBtn = ActionButton(savingSchedule ? "计算中…" : "生成人天排期表") { [weak self] in
            self?.saveSchedule(version: version, launchAfter: false)
        }
        previewBtn.chip(PanelStyle.blue, selected: false)
        previewBtn.isEnabled = !savingSchedule && !launchingSchedule

        let autoRunBtn = ActionButton(launchingSchedule ? "启动中…" : "自动排期（启动排期会话）") { [weak self] in
            self?.saveSchedule(version: version, launchAfter: true)
        }
        autoRunBtn.accent(PanelStyle.teal, primary: true)
        autoRunBtn.isEnabled = !savingSchedule && !launchingSchedule
        autoRunBtn.toolTip = "按所填起止日期与工时生成排期表，并在专属排期会话中通过内置浏览器写入飞书项目"

        formBody.addArrangedSubview(stack([previewBtn, autoRunBtn, spacer()], horizontal: true, spacing: 8))
        fillWidth(formBody)
        addDocumentView(FrostedSurface(formBody, accent: PanelStyle.teal, inset: 12, prominent: true))

        // Card 2: Dedicated Schedule Session Card
        let sessionBody = stack(spacing: 8)
        let statusRaw = record?.executionStatus ?? "planned"
        let statusLabel = statusRaw == "done" ? "已写入飞书" : (statusRaw == "running" ? "排期执行中" : (record?.plan != nil ? "待执行写入" : "未生成排期"))
        let statusTint: NSColor = statusRaw == "done" ? PanelStyle.teal : (statusRaw == "running" ? PanelStyle.blue : PanelStyle.amber)

        let sessionHeader: [NSView] = [
            symbol("bubble.left.and.bubble.right.fill", color: PanelStyle.violet, size: 13),
            text("专属排期会话（与需求开发会话隔离）", size: 12, weight: .semibold, color: PanelStyle.ink),
            spacer(),
            ColorBadge(statusLabel, color: statusTint, size: 9),
        ]
        sessionBody.addArrangedSubview(stack(sessionHeader, horizontal: true, spacing: 6))

        if let tid = record?.threadId, !tid.isEmpty {
            let client = (record?.threadClient.flatMap(ClientID.init(rawValue:))) ?? activeClient
            let title = record?.threadTitle ?? "SOM-\(version) 自动排期"
            sessionBody.addArrangedSubview(stack([
                ColorBadge(client.displayName, color: clientColor(client), size: 9),
                text("已绑定会话：\(title)", size: 11, weight: .medium, color: PanelStyle.ink, lines: 1),
                spacer(),
            ], horizontal: true, spacing: 6))
            let openBtn = ActionButton("原排期会话 ↗") { [weak self] in
                self?.openThread(tid, client: client, title: title)
            }
            openBtn.accent(clientColor(client))
            let sendBtn = ActionButton("发送排期指令") { [weak self] in
                self?.launchScheduleSession(version: version)
            }
            sendBtn.accent(PanelStyle.teal, primary: true)
            let unbindBtn = ActionButton("解绑") { [weak self] in
                self?.bindScheduleThread(version: version, threadId: nil)
            }
            unbindBtn.chip(.secondaryLabelColor, selected: false)
            var controls: [NSView] = [openBtn, sendBtn, unbindBtn]
            if statusRaw != "done" {
                let doneBtn = ActionButton("标记已完成") { [weak self] in
                    self?.markScheduleStatus(version: version, status: "done")
                }
                doneBtn.chip(PanelStyle.teal, selected: false)
                controls.append(doneBtn)
            }
            controls.append(spacer())
            sessionBody.addArrangedSubview(stack(controls, horizontal: true, spacing: 6))
        } else {
            let hint = record?.draftStatus == "prepared"
                ? "已生成专属排期指令（关联码 \(record?.draftMarker ?? "")），在 \(activeClient.displayName) 发送后工作台将自动绑定该会话。"
                : "尚未绑定专属排期会话。点击上方「自动排期」将自动创建并绑定专属排期会话，也可手动关联已有会话 ID。"
            sessionBody.addArrangedSubview(text(hint, size: 11, color: .secondaryLabelColor, lines: 0))
            let manualBindBtn = ActionButton("手动绑定会话 ID") { [weak self] in
                self?.promptBindScheduleThread(version: version)
            }
            manualBindBtn.chip(PanelStyle.violet, selected: false)
            manualBindBtn.isEnabled = record != nil
            var controls: [NSView] = [manualBindBtn]
            if record != nil && statusRaw != "done" {
                let doneBtn = ActionButton("标记已完成") { [weak self] in
                    self?.markScheduleStatus(version: version, status: "done")
                }
                doneBtn.chip(PanelStyle.teal, selected: false)
                controls.append(doneBtn)
            }
            controls.append(spacer())
            sessionBody.addArrangedSubview(stack(controls, horizontal: true, spacing: 6))
        }
        if let note = record?.executionNote, !note.isEmpty {
            sessionBody.addArrangedSubview(text("状态备注：\(note)", size: 10, color: .secondaryLabelColor, lines: 0))
        }
        fillWidth(sessionBody)
        addDocumentView(FrostedSurface(sessionBody, accent: PanelStyle.violet, inset: 12))

        // Card 3: Computed 人天 Schedule Plan Preview
        if let plan = record?.plan {
            let copyBtn = ActionButton("复制排期表") { [weak self] in
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(plan.markdown, forType: .string)
                self?.showNotice("已复制 SOM-\(version) 的 \(self?.formatDays(plan.effectiveAllocatedDays) ?? "11.25天") 排期表（Markdown）。")
            }
            copyBtn.chip(PanelStyle.blue, selected: false)
            addDocumentView(stack([
                sectionHeading("排期预览（\(plan.storyCount) 项 · \(formatDays(plan.effectiveAllocatedDays)) / \(formatHours(plan.allocatedHours))）", icon: "list.number", color: PanelStyle.blue),
                spacer(),
                copyBtn,
            ], horizontal: true, spacing: 6))

            var windowRows: [NSView] = [
                text("工作日：\(plan.startDate) ~ \(plan.endDate)（共 \(plan.workingDayCount) 天，已跳过周末）", size: 11, weight: .medium, color: PanelStyle.ink),
            ]
            if let excluded = plan.excludedDates, !excluded.isEmpty {
                windowRows.append(text("已排除休息日：\(excluded.joined(separator: "、"))", size: 10, weight: .medium, color: PanelStyle.violet, lines: 0))
            }
            windowRows.append(text("主体研发期（后端设计 / 后端开发）：\(plan.devWindow.startDate) ~ \(plan.devWindow.endDate)", size: 10, color: PanelStyle.blue))
            windowRows.append(text("收尾最后 \(plan.tailWindow.days) 天：前后端接口联调 \(plan.tailWindow.integrationStart)~\(plan.tailWindow.integrationEnd) | 冒烟测试 \(plan.tailWindow.smokeStart)~\(plan.tailWindow.smokeEnd)", size: 10, weight: .medium, color: PanelStyle.amber, lines: 0))
            let windowInfo = stack(windowRows, spacing: 4)
            fillWidth(windowInfo)
            addDocumentView(FrostedSurface(windowInfo, accent: PanelStyle.blue, inset: 10))

            for story in plan.stories {
                let storyBody = stack(spacing: 5)
                storyBody.addArrangedSubview(stack([
                    ColorBadge(story.priority, color: story.priority == "P0" ? PanelStyle.red : PanelStyle.blue, size: 9),
                    text(story.title, size: 12, weight: .semibold, color: PanelStyle.ink, lines: 2),
                    spacer(),
                    ColorBadge(formatDays(story.effectiveDays), color: PanelStyle.teal, size: 10),
                ], horizontal: true, spacing: 6))
                for node in story.nodes {
                    let isTail = node.key == "integration" || node.key == "smokeTest"
                    let shortStart = String(node.startDate.dropFirst(5))
                    let shortEnd = String(node.endDate.dropFirst(5))
                    let dateRange = shortStart == shortEnd ? shortStart : "\(shortStart)~\(shortEnd)"
                    let nodeColor: NSColor = isTail ? PanelStyle.amber : .secondaryLabelColor
                    let multiTag = (node.multiOwner == true || isTail) ? " · 仅填\(node.owner)行" : ""
                    let row = stack([
                        text("• \(node.name)（\(node.owner)\(multiTag)）", size: 10, weight: isTail ? .medium : .regular, color: nodeColor),
                        spacer(),
                        text("\(dateRange)  \(formatDays(node.effectiveDays))", size: 10, weight: .medium, color: isTail ? PanelStyle.amber : PanelStyle.ink),
                    ], horizontal: true, spacing: 6)
                    storyBody.addArrangedSubview(row)
                }
                fillWidth(storyBody)
                addDocumentView(FrostedSurface(storyBody, accent: PanelStyle.teal, inset: 10))
            }
        }
    }

    private func saveSchedule(version: String, launchAfter: Bool) {
        let start = scheduleStartField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let end = scheduleEndField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let excluded = scheduleExcludeField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let days = Double(scheduleHoursField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 11.25
        guard !start.isEmpty, !end.isEmpty else {
            showNotice("请先输入有效的开始日期与结束日期（YYYY-MM-DD）。", warning: true)
            return
        }
        savingSchedule = true
        showNotice("正在为 SOM-\(version) 计算 \(formatDays(days)) 自动排期…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> IterationScheduleRecord in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("saveIterationSchedule", fields: [
                    "version": version,
                    "startDate": start,
                    "endDate": end,
                    "excludedDates": excluded,
                    "totalDays": days,
                    "tailDays": 3,
                ])
                struct Resp: Codable { let schedule: IterationScheduleRecord }
                return try JSONDecoder().decode(Resp.self, from: data).schedule
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.savingSchedule = false
                switch result {
                case .success(let saved):
                    self.iterationSchedules[version] = saved
                    let allocDays = self.formatDays(saved.plan?.effectiveAllocatedDays ?? days)
                    let allocHours = self.formatHours(saved.plan?.allocatedHours ?? days * 8)
                    self.showNotice("已生成 SOM-\(version) 共 \(allocDays)（\(allocHours)）排期表（联调/冒烟已锁在最后 \(saved.tailDays) 个工作日）。")
                    self.render()
                    if launchAfter {
                        self.launchScheduleSession(version: version)
                    }
                case .failure(let error):
                    self.showNotice("生成排期失败：\(error.localizedDescription)", warning: true)
                    self.render()
                }
            }
        }
    }

    private func launchScheduleSession(version: String) {
        guard !launchingSchedule else { return }
        launchingSchedule = true
        let targetClient = iterationSchedules[version]?.threadClient.flatMap(ClientID.init(rawValue:)) ?? activeClient
        showNotice("正在启动 SOM-\(version) 专属排期会话（\(targetClient.displayName)）…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> ScheduleLaunchReceipt in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("launchIterationSchedule", fields: [
                    "version": version,
                    "client": targetClient.rawValue,
                ])
                return try JSONDecoder().decode(ScheduleLaunchReceipt.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.launchingSchedule = false
                switch result {
                case .success(let receipt):
                    self.iterationSchedules[version] = receipt.record
                    let launchClient = ClientID(rawValue: receipt.client) ?? targetClient
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(receipt.prompt, forType: .string)
                    if receipt.mode == "existing", let tid = receipt.threadId {
                        let title = receipt.threadTitle ?? "SOM-\(version) 自动排期"
                        let opened = self.openClientApp(launchClient, threadId: tid, urlOverride: receipt.url)
                        if opened && launchClient == .antigravity {
                            AntigravityNavigator.focusConversation(threadId: tid, title: title, preserveClipboard: true) { switched, _ in
                                FloatingToast.show(switched ? "已切到排期会话「\(title)」，排期指令已复制（⌘V 发送）" : "已切到 Antigravity，排期指令已复制（⌘V 发送）")
                            }
                        }
                        self.showNotice(opened
                            ? "已复制 90h 排期指令并打开专属排期会话「\(title)」，按 ⌘V 发送即可执行。"
                            : "排期指令已复制，请手动切到 \(launchClient.displayName) 排期会话粘贴发送。", warning: !opened)
                    } else {
                        let shouldAutoCompose = !launchClient.supportsDeepLinkThread
                        if shouldAutoCompose && !AXIsProcessTrusted() && !UserDefaults.standard.bool(forKey: "dismissedAutoComposeGuide") {
                            self.promptAutoComposeGuidance(for: launchClient)
                        }
                        let opened = self.openClientApp(launchClient, urlOverride: receipt.url, closePopover: true)
                        if opened && shouldAutoCompose && AXIsProcessTrusted() {
                            self.scheduleAutoNewChatAndPaste(for: launchClient)
                        }
                        self.showNotice(opened
                            ? (launchClient == .codex
                                ? "已在 Codex 打开专属排期草稿，发送后自动绑定本迭代排期会话。"
                                : "已复制 90h 排期指令并打开 \(launchClient.displayName)，发送后自动绑定为 SOM-\(version) 专属排期会话。")
                            : "已复制 90h 排期指令，请手动打开 \(launchClient.displayName) 新建会话粘贴发送。", warning: !opened)
                    }
                case .failure(let error):
                    self.showNotice("启动排期会话失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func promptBindScheduleThread(version: String) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "手动绑定 SOM-\(version) 专属排期会话"
        alert.informativeText = "粘贴已有排期会话的 UUID（如 Antigravity / Codex 会话 ID），后续点击「原排期会话 ↗」即可一键直达。"
        let (row, field) = makeLabeledField(label: "排期会话 UUID", initial: iterationSchedules[version]?.threadId, placeholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx")
        let accessory = stack([row], spacing: 6)
        accessory.frame = NSRect(x: 0, y: 0, width: 320, height: 54)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "绑定")
        alert.addButton(withTitle: "取消")
        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }
        let tid = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tid.isEmpty else { return }
        bindScheduleThread(version: version, threadId: tid)
    }

    private func bindScheduleThread(version: String, threadId: String?) {
        let bridge = self.bridge, workspace = configuration.workspace
        let client = activeClient.rawValue
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> IterationScheduleRecord in
                try bridge.ensureRunning(workspace: workspace)
                var fields: [String: Any] = ["version": version, "client": client]
                if let threadId { fields["threadId"] = threadId } else { fields["threadId"] = NSNull() }
                let data = try bridge.request("bindIterationSchedule", fields: fields)
                struct Resp: Codable { let schedule: IterationScheduleRecord }
                return try JSONDecoder().decode(Resp.self, from: data).schedule
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let saved):
                    self.iterationSchedules[version] = saved
                    self.showNotice(threadId != nil ? "已绑定 SOM-\(version) 专属排期会话。" : "已解绑 SOM-\(version) 专属排期会话。")
                case .failure(let error):
                    self.showNotice("更新排期会话绑定失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func markScheduleStatus(version: String, status: String) {
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> IterationScheduleRecord in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("updateIterationScheduleStatus", fields: [
                    "version": version,
                    "status": status,
                    "note": "本人确认 SOM-\(version) 排期已同步飞书项目。",
                ])
                struct Resp: Codable { let schedule: IterationScheduleRecord }
                return try JSONDecoder().decode(Resp.self, from: data).schedule
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success(let saved):
                    self.iterationSchedules[version] = saved
                    self.showNotice("已更新 SOM-\(version) 排期状态为已完成。")
                case .failure(let error):
                    self.showNotice("更新排期状态失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    func loadReleaseSummary(silent: Bool = false) {
        let version = iterationSelection.version ?? "all"
        loadedReleaseVersion = version
        loadingReleaseSummary = true
        if !silent { render() }
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> ReleaseSummaryPayload in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("releaseSummary", fields: ["version": version])
                return try JSONDecoder().decode(ReleaseSummaryPayload.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.loadingReleaseSummary = false
                switch result {
                case .success(let summary):
                    self.releaseSummary = summary
                case .failure(let error):
                    self.loadedReleaseVersion = nil
                    if !silent {
                        self.showNotice("加载发版总览失败：\(error.localizedDescription)", warning: true)
                    }
                }
                self.render()
            }
        }
    }

    func renderReleaseOverview() {
        let versionLabel: String = {
            if let v = iterationSelection.version, v != "all", !v.isEmpty { return "SOM-\(v)" }
            return "全部迭代"
        }()

        let analyzeIterBtn = ActionButton(analyzingIteration ? "识别并生成中…" : "智能识别本迭代") { [weak self] in
            self?.runReleaseAnalysis(for: nil, overwrite: true)
        }
        analyzeIterBtn.isEnabled = !analyzingIteration
        analyzeIterBtn.accent(PanelStyle.violet)
        analyzeIterBtn.toolTip = "自动扫描本迭代全部未完结需求的 Git diff 与步骤证据，识别 DMS / 环境变量 / 发版顺序 / 跨需求 DDL 冲突，并自动生成或原地更新本迭代飞书发版文档"

        let refreshBtn = ActionButton(loadingReleaseSummary ? "刷新中…" : "刷新") { [weak self] in
            self?.loadReleaseSummary()
        }
        refreshBtn.isEnabled = !loadingReleaseSummary
        refreshBtn.accent(PanelStyle.blue)

        var headerActions: [NSView] = [
            sectionHeading("发版总览 · \(versionLabel)", icon: "shippingbox.fill", color: PanelStyle.teal),
            spacer(),
            analyzeIterBtn,
        ]
        if let summary = releaseSummary {
            let copyBtn = ActionButton("复制清单") { [weak self] in
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(summary.copyText, forType: .string)
                self?.showNotice("已复制 \(versionLabel) 发版总览清单（Markdown），可直接粘贴到发版群或文档。")
            }
            copyBtn.accent(PanelStyle.teal, primary: true)
            headerActions.append(copyBtn)
        }
        headerActions.append(refreshBtn)
        addDocumentView(stack(headerActions, horizontal: true, spacing: 6))

        guard let summary = releaseSummary else {
            let msg = loadingReleaseSummary ? "正在汇总本迭代服务分支、SQL/配置清单与费用明细…" : "暂未获取到发版总览数据，点击右上角刷新重试。"
            let box = stack([text(msg, size: 12, color: .secondaryLabelColor, lines: 0)], spacing: 6)
            fillWidth(box)
            addDocumentView(FrostedSurface(box, accent: PanelStyle.blue, inset: 14))
            return
        }

        // 1. KPI Summary Card
        let kpiRow1 = stack([
            usageMetric("迭代需求", value: "\(summary.completedCount)/\(summary.totalRequirements) 完结", color: PanelStyle.teal),
            usageMetric("QA / 准备", value: "\(summary.qaDoneCount) / \(summary.prepDoneCount)", color: PanelStyle.blue),
        ], horizontal: true, spacing: 12)
        kpiRow1.distribution = .fillEqually
        let kpiRow2 = stack([
            usageMetric("待线上核验", value: "\(summary.prodVerifyPendingCount) 项", color: summary.prodVerifyPendingCount > 0 ? PanelStyle.amber : PanelStyle.teal),
            usageMetric("停滞 ≥ 2天", value: "\(summary.stagnantCount) 项", color: summary.stagnantCount > 0 ? PanelStyle.amber : .secondaryLabelColor),
        ], horizontal: true, spacing: 12)
        kpiRow2.distribution = .fillEqually
        let kpiBody = stack([kpiRow1, kpiRow2], spacing: 8)
        fillWidth(kpiBody)
        addDocumentView(FrostedSurface(kpiBody, accent: PanelStyle.teal, inset: 12, prominent: true))

        // 1.2 Feishu Release Document Card
        let docInfo = summary.releaseDoc
        let docBody = stack(spacing: 6)
        if let docURLString = docInfo?.url, !docURLString.isEmpty, let docURL = URL(string: docURLString) {
            let openDocBtn = ActionButton("打开飞书文档") {
                NSWorkspace.shared.open(docURL)
            }
            openDocBtn.accent(PanelStyle.blue, primary: true)
            let copyURLBtn = ActionButton("复制链接") { [weak self] in
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(docURLString, forType: .string)
                self?.showNotice("已复制飞书发版文档链接。")
            }
            copyURLBtn.accent(PanelStyle.teal)
            var titleRow: [NSView] = [
                symbol("doc.text.fill", color: PanelStyle.blue, size: 13),
                text(docInfo?.title ?? "\(versionLabel) 发版文档", size: 12, weight: .semibold, color: PanelStyle.ink, lines: 1),
            ]
            if let rev = docInfo?.revisionId {
                titleRow.append(ColorBadge("rev \(rev)", color: PanelStyle.teal, size: 9))
            }
            titleRow.append(spacer())
            titleRow.append(copyURLBtn)
            titleRow.append(openDocBtn)
            docBody.addArrangedSubview(stack(titleRow, horizontal: true, spacing: 6))

            let urlLabel = text(docURLString, size: 10, color: PanelStyle.blue, lines: 1)
            urlLabel.font = .monospacedSystemFont(ofSize: 10, weight: .regular)
            urlLabel.isSelectable = true
            docBody.addArrangedSubview(urlLabel)

            var footBits: [String] = []
            if let updatedAt = docInfo?.updatedAt, !updatedAt.isEmpty {
                let displayTime: String = {
                    let isoFrac = ISO8601DateFormatter()
                    isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                    let isoPlain = ISO8601DateFormatter()
                    if let d = isoFrac.date(from: updatedAt) ?? isoPlain.date(from: updatedAt) {
                        let f = DateFormatter()
                        f.dateFormat = "MM-dd HH:mm"
                        return f.string(from: d)
                    }
                    return String(updatedAt.replacingOccurrences(of: "T", with: " ").prefix(16))
                }()
                footBits.append("最近同步：\(displayTime)")
            }
            footBits.append("重复点击「智能识别本迭代」将原地更新本文档")
            docBody.addArrangedSubview(text(footBits.joined(separator: " · "), size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(docBody)
            addDocumentView(FrostedSurface(docBody, accent: PanelStyle.blue, inset: 10))
        } else {
            var emptyRow: [NSView] = [
                symbol("doc.badge.plus", color: PanelStyle.violet, size: 13),
                text("飞书发版文档", size: 12, weight: .semibold, color: PanelStyle.ink),
                ColorBadge("未生成", color: .secondaryLabelColor, size: 9),
                spacer(),
            ]
            if let folderStr = docInfo?.folderUrl, !folderStr.isEmpty, let folderURL = URL(string: folderStr) {
                let openFolderBtn = ActionButton("迭代目录") {
                    NSWorkspace.shared.open(folderURL)
                }
                openFolderBtn.accent(PanelStyle.blue)
                emptyRow.append(openFolderBtn)
            }
            docBody.addArrangedSubview(stack(emptyRow, horizontal: true, spacing: 6))
            docBody.addArrangedSubview(text("点击右上角「智能识别本迭代」会自动扫描并生成本迭代飞书发版文档；之后重复点击会直接更新同一篇文档。", size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(docBody)
            addDocumentView(FrostedSurface(docBody, accent: PanelStyle.violet, inset: 10))
        }

        // 1.3 som-radar Release Monitor Bot Card
        let monInfo = summary.releaseMonitor
        let monURLString = monInfo?.monitorUrl ?? "https://som-radar--som.ali-test.xlbsoft.com/#/log-monitor"
        let monRules = monInfo?.rules ?? []
        let monOtherVersion = monInfo?.status == "other_version"
        let monConfigured = !monOtherVersion && !(monInfo?.chatId ?? "").isEmpty && !monRules.isEmpty
        let monBody = stack(spacing: 6)

        if monConfigured {
            let currentStage = monInfo?.stage ?? ((monInfo?.enabled == true) ? "full" : (monInfo?.isPreRelease == true ? "standby" : "paused"))
            let isGrayActive = currentStage == "gray"
            let isFullActive = currentStage == "full"
            let isAnyActive = isGrayActive || isFullActive
            let isStandby = currentStage == "standby" || (!isAnyActive && monInfo?.isPreRelease == true)
            let statusLabel: String = {
                if isGrayActive { return "仅灰度运行中" }
                if isFullActive { return "灰度+生产运行中" }
                return isStandby ? "待发版暂停" : "已暂停"
            }()
            let statusColor: NSColor = isAnyActive ? PanelStyle.teal : (isStandby ? PanelStyle.blue : PanelStyle.amber)

            let syncMonBtn = ActionButton(settingUpMonitor ? "更新中…" : "更新规则") { [weak self] in
                self?.setupReleaseMonitor()
            }
            syncMonBtn.isEnabled = !settingUpMonitor && !togglingMonitor
            syncMonBtn.accent(PanelStyle.violet)
            syncMonBtn.toolTip = "复用当前飞书监控群，按最新需求与代码改动原地更新 som-radar 合并监控规则"

            var monHeader: [NSView] = [
                symbol("bell.badge.fill", color: statusColor, size: 13),
                text("发布监控机器人", size: 12, weight: .semibold, color: PanelStyle.ink),
                ColorBadge(statusLabel, color: statusColor, size: 9),
            ]
            if let botName = monInfo?.botName, !botName.isEmpty {
                monHeader.append(ColorBadge(botName, color: PanelStyle.blue, size: 9))
            }
            monHeader.append(spacer())
            monHeader.append(syncMonBtn)
            if let monURL = URL(string: monURLString) {
                let openRadarBtn = ActionButton("som-radar") {
                    NSWorkspace.shared.open(monURL)
                }
                openRadarBtn.accent(PanelStyle.blue)
                monHeader.append(openRadarBtn)
            }
            monBody.addArrangedSubview(stack(monHeader, horizontal: true, spacing: 6))

            if let primaryRule = monRules.first {
                let interval = (primaryRule.interval ?? "").replacingOccurrences(of: "PT", with: "").lowercased()
                let ruleLine = "\(primaryRule.title ?? primaryRule.ruleId)（\(primaryRule.ruleId)\(interval.isEmpty ? "" : " · 每 \(interval)")）"
                monBody.addArrangedSubview(text("监控规则：\(ruleLine)", size: 10, weight: .medium, color: PanelStyle.ink, lines: 0))
            }

            if let chatId = monInfo?.chatId, !chatId.isEmpty {
                let chatDisplay = (monInfo?.chatName?.isEmpty == false ? "\(monInfo!.chatName!) · " : "") + chatId
                let chatLabel = text("飞书告警群：\(chatDisplay)", size: 10, color: PanelStyle.blue, lines: 1)
                chatLabel.font = .monospacedSystemFont(ofSize: 10, weight: .regular)
                chatLabel.isSelectable = true
                let copyChatBtn = ActionButton("复制群ID") { [weak self] in
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(chatId, forType: .string)
                    self?.showNotice("已复制飞书监控群 chat_id：\(chatId)")
                }
                copyChatBtn.accent(PanelStyle.teal)
                monBody.addArrangedSubview(stack([chatLabel, spacer(), copyChatBtn], horizontal: true, spacing: 6))
            }

            // Stage mode switcher for the single unified rule (仅开灰度 / 全开(灰+生) / 暂停)
            let grayStageBtn = ActionButton(togglingMonitor ? "切换中…" : (isGrayActive ? "● 仅灰度(15m)" : "仅开灰度")) { [weak self] in
                self?.toggleReleaseMonitor(stage: "gray", label: "仅灰度监控")
            }
            grayStageBtn.isEnabled = !settingUpMonitor && !togglingMonitor && !isGrayActive
            grayStageBtn.accent(PanelStyle.teal, primary: isGrayActive)
            grayStageBtn.toolTip = "原地切换本规则为仅监控灰度实例（15分钟周期），避免生产老报错干扰"

            let fullStageBtn = ActionButton(togglingMonitor ? "切换中…" : (isFullActive ? "● 灰+生全量(30m)" : "全开(灰+生)")) { [weak self] in
                self?.toggleReleaseMonitor(stage: "full", label: "灰度+生产全量监控")
            }
            fullStageBtn.isEnabled = !settingUpMonitor && !togglingMonitor && !isFullActive
            fullStageBtn.accent(PanelStyle.teal, primary: isFullActive)
            fullStageBtn.toolTip = "原地开启灰度 + 生产需求日志 + 数据核对全量监控（30分钟周期）"

            let pauseStageBtn = ActionButton(togglingMonitor ? "切换中…" : (!isAnyActive ? "● 已暂停" : "暂停")) { [weak self] in
                self?.toggleReleaseMonitor(stage: "paused", label: "暂停监控")
            }
            pauseStageBtn.isEnabled = !settingUpMonitor && !togglingMonitor && isAnyActive
            pauseStageBtn.accent(PanelStyle.amber, primary: !isAnyActive)
            pauseStageBtn.toolTip = "暂停本迭代监控规则（保留群与规则配置）"

            monBody.addArrangedSubview(stack([
                text("监控阶段：", size: 10, color: .secondaryLabelColor),
                grayStageBtn,
                fullStageBtn,
                pauseStageBtn,
                spacer(),
            ], horizontal: true, spacing: 5))

            if isStandby, let hint = monInfo?.activationHint, !hint.isEmpty {
                monBody.addArrangedSubview(text("⏸ \(hint)", size: 10, color: PanelStyle.blue, lines: 0))
            }

            let apiList = monInfo?.monitoredApis ?? []
            let rawApis = monInfo?.apis ?? []
            let apiCount = !apiList.isEmpty ? apiList.count : rawApis.count
            if apiCount > 0 {
                let expandBtn = ActionButton(monitorApisExpanded ? "收起接口" : "查看 \(apiCount) 个接口") { [weak self] in
                    self?.monitorApisExpanded.toggle()
                    self?.render()
                }
                expandBtn.isBordered = false
                expandBtn.contentTintColor = PanelStyle.blue
                let previewApis = (!apiList.isEmpty ? apiList.prefix(2).map(\.api) : Array(rawApis.prefix(2))).joined(separator: "、")
                let suffix = apiCount > 2 ? " 等 \(apiCount) 个" : ""
                monBody.addArrangedSubview(stack([
                    text("精准按接口监控：\(previewApis)\(suffix)", size: 10, color: PanelStyle.ink, lines: 1),
                    spacer(),
                    expandBtn,
                ], horizontal: true, spacing: 6))

                if monitorApisExpanded {
                    let detailLines: [String] = !apiList.isEmpty
                        ? apiList.map { entry in
                            let svc = entry.service.map { "[\($0)] " } ?? ""
                            let src = entry.source == "callchain" ? "（调用链反推）" : ""
                            return "• \(svc)\(entry.api)\(src)"
                        }
                        : rawApis.map { "• \($0)" }
                    let apiBlock = text(detailLines.joined(separator: "\n"), size: 10, color: .secondaryLabelColor, lines: 0)
                    apiBlock.font = .monospacedSystemFont(ofSize: 9.5, weight: .regular)
                    apiBlock.isSelectable = true
                    monBody.addArrangedSubview(apiBlock)
                }
            }

            var monFoot: [String] = []
            if let svcs = monInfo?.services, !svcs.isEmpty {
                monFoot.append("服务：\(svcs.joined(separator: "、"))")
            }
            if let verifyCount = monInfo?.dataVerifyCount, verifyCount > 0 {
                monFoot.append("已内嵌数据核对区块（\(verifyCount) 项需求）")
            }
            monFoot.append("正常静默，报错/超时发群 @ 你")
            monBody.addArrangedSubview(text(monFoot.joined(separator: " · "), size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(monBody)
            addDocumentView(FrostedSurface(monBody, accent: statusColor, inset: 10))
        } else if monOtherVersion {
            let activeVer = monInfo?.activeVersion ?? ""
            let activeLabel = activeVer.isEmpty ? "其他迭代" : "SOM-\(activeVer)"
            let switchBtn = ActionButton(settingUpMonitor ? "正在切换覆盖…" : "切换监控到本迭代") { [weak self] in
                self?.setupReleaseMonitor()
            }
            switchBtn.isEnabled = !settingUpMonitor
            switchBtn.accent(PanelStyle.teal, primary: true)
            switchBtn.toolTip = "直接原地覆盖更新同一条 som-radar 规则为本迭代接口，并复用现有飞书群，不新增多余规则或群聊"

            var switchRow: [NSView] = [
                symbol("arrow.triangle.2.circlepath.circle.fill", color: PanelStyle.blue, size: 13),
                text("发布监控机器人", size: 12, weight: .semibold, color: PanelStyle.ink),
                ColorBadge("当前绑定 \(activeLabel)", color: PanelStyle.blue, size: 9),
                spacer(),
                switchBtn,
            ]
            if let monURL = URL(string: monURLString) {
                let openRadarBtn = ActionButton("som-radar") {
                    NSWorkspace.shared.open(monURL)
                }
                openRadarBtn.accent(PanelStyle.blue)
                switchRow.append(openRadarBtn)
            }
            monBody.addArrangedSubview(stack(switchRow, horizontal: true, spacing: 6))
            let hintText = monInfo?.activationHint ?? "点击「切换监控到本迭代」将直接原地修改同一条 som-radar 规则并复用现有飞书群，不会再新增规则或群聊。"
            monBody.addArrangedSubview(text(hintText, size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(monBody)
            addDocumentView(FrostedSurface(monBody, accent: PanelStyle.blue, inset: 10))
        } else {
            let addMonBtn = ActionButton(settingUpMonitor ? "正在拉群并配置…" : "一键添加监控机器人") { [weak self] in
                self?.setupReleaseMonitor()
            }
            addMonBtn.isEnabled = !settingUpMonitor
            addMonBtn.accent(PanelStyle.teal, primary: true)
            addMonBtn.toolTip = "在飞书为你和 som-radar 机器人自动拉群，并按本迭代需求自动配置灰度/生产日志与数据核对监控规则"

            var emptyMonRow: [NSView] = [
                symbol("bell.badge.plus", color: PanelStyle.teal, size: 13),
                text("发布监控机器人", size: 12, weight: .semibold, color: PanelStyle.ink),
                ColorBadge("未配置", color: .secondaryLabelColor, size: 9),
                spacer(),
                addMonBtn,
            ]
            if let monURL = URL(string: monURLString) {
                let openRadarBtn = ActionButton("som-radar") {
                    NSWorkspace.shared.open(monURL)
                }
                openRadarBtn.accent(PanelStyle.blue)
                emptyMonRow.append(openRadarBtn)
            }
            monBody.addArrangedSubview(stack(emptyMonRow, horizontal: true, spacing: 6))
            monBody.addArrangedSubview(text("一键为你和机器人拉专属飞书群，并在 som-radar 自动创建本迭代「灰度 + 生产」需求日志监控（含 SQL / 核验需求时同步开启数据核对异常监控）；平时静默，有异常自动发群 @ 你并附 AI 诊断。", size: 10, color: .secondaryLabelColor, lines: 0))
            fillWidth(monBody)
            addDocumentView(FrostedSurface(monBody, accent: PanelStyle.teal, inset: 10))
        }

        // 1.5 Cross-Requirement DDL Conflicts Banner
        if let conflicts = summary.conflicts, !conflicts.isEmpty {
            let conflictBody = stack(spacing: 6)
            conflictBody.addArrangedSubview(stack([
                symbol("exclamationmark.octagon.fill", color: PanelStyle.red, size: 14),
                text("高危提醒：跨需求 DDL / 索引冲突（\(conflicts.count)）", size: 12, weight: .semibold, color: PanelStyle.red),
                spacer(),
            ], horizontal: true, spacing: 6))
            for msg in conflicts {
                let line = text("• \(msg)", size: 11, color: PanelStyle.ink, lines: 0)
                line.isSelectable = true
                conflictBody.addArrangedSubview(line)
            }
            fillWidth(conflictBody)
            addDocumentView(FrostedSurface(conflictBody, accent: PanelStyle.red, inset: 10))
        }

        // 2. Iteration Token & Cost Card
        let cost = summary.costSummary
        let costRow = stack([
            usageMetric("本迭代累计 Token", value: compactTokens(cost.totalTokens), color: PanelStyle.violet),
            usageMetric("估算总价值", value: "≈ \(usd(cost.estimatedUSD))", color: PanelStyle.teal),
        ], horizontal: true, spacing: 12)
        costRow.distribution = .fillEqually
        let costBody = stack([costRow], spacing: 6)
        if let actual = cost.codexActualUSD {
            costBody.addArrangedSubview(text("Codex 网关实扣：\(usd(actual))（含 Codex 与 Antigravity 估算合计）", size: 10, color: .secondaryLabelColor, lines: 0))
        }
        if let byClient = cost.byClient {
            let parts = ["codex": "Codex", "antigravity": "Antigravity", "qoder": "Qoder"].compactMap { key, label -> String? in
                guard let entry = byClient[key], entry.tasks > 0 || entry.tokens > 0 || (entry.credits ?? 0) > 0 else { return nil }
                if key == "qoder", entry.tokens == 0, let credits = entry.credits, credits > 0 {
                    return "\(label)：\(entry.tasks)项 / \(String(format: "%.2f", credits)) Credits"
                }
                let creditSuffix = (entry.credits ?? 0) > 0 ? " / \(String(format: "%.2f", entry.credits ?? 0)) Credits" : ""
                return "\(label)：\(entry.tasks)项 / \(compactTokens(entry.tokens)) / ≈\(usd(entry.estimatedUSD))\(creditSuffix)"
            }
            if !parts.isEmpty {
                costBody.addArrangedSubview(text(parts.joined(separator: " | "), size: 10, color: .secondaryLabelColor, lines: 0))
            }
        }
        fillWidth(costBody)
        addDocumentView(FrostedSurface(costBody, accent: PanelStyle.violet, inset: 12))

        // 3. Pending Prod-Verify Queue
        if !summary.prodVerifyQueue.isEmpty {
            addDocumentView(sectionHeading("待线上核验清单（\(summary.prodVerifyQueue.count)）", icon: "waveform.path.ecg", color: PanelStyle.amber))
            let pvBody = stack(spacing: 8)
            for entry in summary.prodVerifyQueue {
                let jump = ActionButton("详情 →") { [weak self] in
                    self?.selectRequirementForDetail(entry.id)
                }
                jump.isBordered = false; jump.contentTintColor = PanelStyle.blue
                let rowViews: [NSView] = [
                    ColorBadge(entry.due ? "已到期" : "待复查", color: entry.due ? PanelStyle.red : PanelStyle.amber, size: 9),
                    text(entry.title, size: 12, weight: .medium, color: PanelStyle.ink, lines: 2),
                    spacer(),
                    jump,
                ]
                pvBody.addArrangedSubview(stack(rowViews, horizontal: true, spacing: 6))
                var subParts: [String] = []
                if let pv = entry.prodVersion, !pv.isEmpty { subParts.append("版本 \(pv)") }
                if let rm = entry.remindAt, !rm.isEmpty { subParts.append("复查时间 \(rm)") }
                if let nt = entry.note, !nt.isEmpty { subParts.append(nt) }
                if !subParts.isEmpty {
                    pvBody.addArrangedSubview(text(subParts.joined(separator: " | "), size: 10, color: .secondaryLabelColor, lines: 0))
                }
            }
            fillWidth(pvBody)
            addDocumentView(FrostedSurface(pvBody, accent: PanelStyle.amber, inset: 10))
        }

        // 4. SQL & Config Rollup
        if !summary.sqlItems.isEmpty || !summary.configItems.isEmpty {
            addDocumentView(sectionHeading("SQL / 轻舟配置确认汇总", icon: "cylinder.split.1x2", color: PanelStyle.blue))
            let noteBody = stack(spacing: 6)
            for item in summary.sqlItems {
                let stateLabel = item.status == "done" ? "已备齐" : "待核对"
                let c = item.status == "done" ? PanelStyle.teal : PanelStyle.amber
                noteBody.addArrangedSubview(text("[SQL · \(stateLabel)] \(item.title)：\(item.note)", size: 11, color: c, lines: 0))
            }
            for item in summary.configItems {
                let stateLabel = item.status == "done" ? "已备齐" : "待核对"
                let c = item.status == "done" ? PanelStyle.teal : PanelStyle.amber
                noteBody.addArrangedSubview(text("[轻舟配置 · \(stateLabel)] \(item.title)：\(item.note)", size: 11, color: c, lines: 0))
            }
            fillWidth(noteBody)
            addDocumentView(FrostedSurface(noteBody, accent: PanelStyle.blue, inset: 10))
        }

        // 5. Services Grouped List
        addDocumentView(sectionHeading("涉及服务与分支（\(summary.services.count)）", icon: "server.rack", color: PanelStyle.blue))
        if summary.services.isEmpty {
            let emptyBox = stack([text("当前迭代暂无已登记的服务分支。", size: 11, color: .secondaryLabelColor)], spacing: 4)
            fillWidth(emptyBox)
            addDocumentView(FrostedSurface(emptyBox, accent: .secondaryLabelColor, inset: 10))
        } else {
            for svc in summary.services {
                let svcBody = stack(spacing: 6)
                svcBody.addArrangedSubview(stack([
                    symbol("cube.box.fill", color: PanelStyle.blue, size: 13),
                    text(svc.service, size: 13, weight: .semibold, color: PanelStyle.ink),
                    ColorBadge("\(svc.count) 项需求", color: PanelStyle.blue, size: 9),
                    spacer(),
                ], horizontal: true, spacing: 6))
                for req in svc.items {
                    let jump = ActionButton("详情") { [weak self] in
                        self?.selectRequirementForDetail(req.id)
                    }
                    jump.isBordered = false; jump.contentTintColor = PanelStyle.blue
                    let stateText = req.complete ? "已完结" : (req.prepDone ? "待上线/核验" : (req.qaDone ? "待上线准备" : "研发/测试中"))
                    let stateColor: NSColor = req.complete ? PanelStyle.teal : (req.prepDone ? PanelStyle.blue : PanelStyle.amber)
                    svcBody.addArrangedSubview(stack([
                        text(req.title, size: 11, weight: .medium, color: PanelStyle.ink, lines: 2),
                        spacer(),
                        ColorBadge(stateText, color: stateColor, size: 9),
                        jump,
                    ], horizontal: true, spacing: 6))
                    var metaBits: [String] = []
                    if let br = req.branch, !br.isEmpty { metaBits.append(br) }
                    if let pv = req.prodVersion, !pv.isEmpty { metaBits.append("生产 \(pv)") }
                    if !metaBits.isEmpty {
                        let line = text(metaBits.joined(separator: " | "), size: 10, color: .secondaryLabelColor, lines: 0)
                        line.font = .monospacedSystemFont(ofSize: 10, weight: .regular)
                        line.isSelectable = true
                        svcBody.addArrangedSubview(line)
                    }
                }
                fillWidth(svcBody)
                addDocumentView(FrostedSurface(svcBody, accent: PanelStyle.blue, inset: 10))
            }
        }
    }

    private func renderReleaseSection(_ item: Requirement) {
        let meta = item.releaseMeta
        let prepRecord = item.steps?["releasePrep"]
        let verifyRecord = item.steps?["prodVerify"]
        let prepResolved = item.isStepResolved("releasePrep")
        let verifyResolved = item.isStepResolved("prodVerify")
        let verifyDue = item.isProdVerifyDue(workflow)

        let prepBadgeText = prepRecord?.status == "exempt" ? "准备免检" : (prepResolved ? "准备就绪" : "待准备")
        let prepBadgeColor: NSColor = prepResolved ? PanelStyle.teal : PanelStyle.amber
        let verifyBadgeText = verifyRecord?.status == "exempt" ? "核验免检" : (verifyResolved ? "核验通过" : (verifyDue ? "待复查(到期)" : (meta?.needsProdVerify == true ? "待线上核验" : "未核验")))
        let verifyBadgeColor: NSColor = verifyResolved ? PanelStyle.teal : (verifyDue ? PanelStyle.red : (meta?.needsProdVerify == true ? PanelStyle.amber : .secondaryLabelColor))

        let isAnalyzing = analyzingRelease.contains(item.id)
        let analyzeBtn = ActionButton(isAnalyzing ? "识别中…" : "智能识别") { [weak self] in
            self?.runReleaseAnalysis(for: item, overwrite: true)
        }
        analyzeBtn.chip(PanelStyle.violet, selected: false)
        analyzeBtn.isEnabled = !isAnalyzing
        analyzeBtn.toolTip = "扫描本需求的 Git diff 与步骤证据，自动判断 DMS/SQL、环境变量、发版顺序、回滚预案及同迭代 DDL 冲突"

        addDocumentView(stack([
            sectionHeading("上线前准备与线上核验", icon: "checkmark.shield", color: PanelStyle.teal),
            spacer(),
            analyzeBtn,
            ColorBadge(prepBadgeText, color: prepBadgeColor, size: 9),
            ColorBadge(verifyBadgeText, color: verifyBadgeColor, size: 9),
        ], horizontal: true, spacing: 6))

        let body = stack(spacing: 8)

        if let conflicts = meta?.analysis?.conflicts, !conflicts.isEmpty {
            for msg in conflicts {
                let warn = text("⚠ \(msg)", size: 11, weight: .medium, color: PanelStyle.red, lines: 0)
                warn.isSelectable = true
                body.addArrangedSubview(warn)
            }
        }
        if !item.complete(workflow), meta?.analysis?.mergedToProd == true {
            let quickDone = ActionButton("一键完成") { [weak self] in self?.promptManualComplete(item) }
            quickDone.chip(PanelStyle.teal, selected: false)
            body.addArrangedSubview(stack([
                symbol("checkmark.circle.fill", color: PanelStyle.teal, size: 12),
                text("检测到需求分支已合入 origin/prod，若确认线上已收尾可一键完成", size: 10, weight: .medium, color: PanelStyle.teal, lines: 0),
                spacer(),
                quickDone,
            ], horizontal: true, spacing: 6))
        }
        if let analyzedAt = meta?.analysis?.analyzedAt, !analyzedAt.isEmpty {
            body.addArrangedSubview(text("智能识别于 \(compactTimestamp(analyzedAt))（基于真实代码 diff 与步骤证据）", size: 10, color: .secondaryLabelColor, lines: 0))
        }

        // Step 13 interactive 4-item checklist
        func checkChip(_ title: String, key: String, current: String?) -> ActionButton {
            let state = current ?? "pending"
            let symbolPrefix = state == "done" ? "✓ " : (state == "na" ? "— " : "○ ")
            let color: NSColor = state == "done" ? PanelStyle.teal : (state == "na" ? .secondaryLabelColor : PanelStyle.amber)
            let nextState = state == "pending" ? "done" : (state == "done" ? "na" : "pending")
            let btn = ActionButton("\(symbolPrefix)\(title)") { [weak self] in
                self?.patchReleaseMeta(item, patch: [key: nextState], successMessage: "已更新「\(title)」状态。")
            }
            btn.chip(color, selected: state == "done")
            btn.toolTip = "点击循环切换：待核对 → 已备齐 → 不涉及"
            return btn
        }

        let checkRow1 = stack([
            checkChip("SQL/DMS", key: "sqlCheck", current: meta?.sqlCheck),
            checkChip("轻舟配置确认", key: "configCheck", current: meta?.configCheck),
            spacer(),
        ], horizontal: true, spacing: 6)
        let checkRow2 = stack([
            checkChip("发版顺序", key: "orderCheck", current: meta?.orderCheck),
            checkChip("回滚预案", key: "rollbackCheck", current: meta?.rollbackCheck),
            spacer(),
        ], horizontal: true, spacing: 6)
        body.addArrangedSubview(checkRow1)
        body.addArrangedSubview(checkRow2)

        let noteLines: [(String, String?)] = [
            ("SQL", meta?.sqlNote),
            ("配置", meta?.configNote),
            ("顺序", meta?.orderNote),
            ("回滚", meta?.rollbackNote),
        ]
        for (label, value) in noteLines {
            if let value, !value.isEmpty {
                let line = text("• \(label)：\(value)", size: 10, color: .secondaryLabelColor, lines: 0)
                line.isSelectable = true
                body.addArrangedSubview(line)
            }
        }

        let skipPrepBtn = ActionButton("无变更免检") { [weak self] in
            self?.patchReleaseMeta(item, patch: ["skipReleasePrep": true], successMessage: "第13步上线前准备已标记为无变更免检。")
        }
        skipPrepBtn.chip(.secondaryLabelColor, selected: false)
        skipPrepBtn.isEnabled = !prepResolved

        let editNotesBtn = ActionButton("清单说明") { [weak self] in
            self?.promptEditReleaseNotes(item)
        }
        editNotesBtn.chip(PanelStyle.blue, selected: false)

        let recordProdBtn = ActionButton(meta?.prodVersion != nil ? "更新生产版" : "登记生产版") { [weak self] in
            self?.promptRecordProdRelease(item)
        }
        recordProdBtn.chip(PanelStyle.violet, selected: meta?.prodVersion != nil)
        recordProdBtn.toolTip = "仅做本地生产版本与上线时间登记，不会自动触发生产发布"

        body.addArrangedSubview(stack([skipPrepBtn, editNotesBtn, recordProdBtn, spacer()], horizontal: true, spacing: 6))

        if let pv = meta?.prodVersion, !pv.isEmpty {
            let released = meta?.prodReleasedAt.map { " | 上线 \($0)" } ?? ""
            let ticket = meta?.releaseTicket.map { " | 工单 \($0)" } ?? ""
            let line = text("生产登记：\(pv)\(released)\(ticket)", size: 11, weight: .medium, color: PanelStyle.violet, lines: 0)
            line.isSelectable = true
            body.addArrangedSubview(line)
        }

        let sep = NSBox(); sep.boxType = .separator
        body.addArrangedSubview(sep)

        // Step 14 Prod Verify controls
        var verifyDesc = "第14步 线上数据与流量核验："
        if verifyRecord?.status == "exempt" {
            verifyDesc += "已确认无需线上核验（免检）"
        } else if verifyResolved {
            verifyDesc += "已通过核验"
        } else if meta?.needsProdVerify == true {
            let remind = meta?.prodVerifyRemindAt.map { "（复查时间：\($0)）" } ?? ""
            verifyDesc += "已开启核验\(remind)"
        } else {
            verifyDesc += "按需开启 DMS 只读核数与 Grafana 巡检，或点击免检收口"
        }
        body.addArrangedSubview(text(verifyDesc, size: 11, color: verifyDue ? PanelStyle.red : PanelStyle.ink, lines: 0))
        if let pvNote = meta?.prodVerifyNote, !pvNote.isEmpty {
            let n = text("核验关注点：\(pvNote)", size: 10, color: .secondaryLabelColor, lines: 0)
            n.isSelectable = true
            body.addArrangedSubview(n)
        }

        let verifyExemptBtn = ActionButton("无需核验免检") { [weak self] in
            self?.patchReleaseMeta(item, patch: ["markProdVerifyExempt": true], successMessage: "第14步线上核验已标记免检。")
        }
        verifyExemptBtn.chip(.secondaryLabelColor, selected: verifyRecord?.status == "exempt")

        let enableVerifyBtn = ActionButton(meta?.needsProdVerify == true ? "修改复查提醒" : "开启核验提醒") { [weak self] in
            self?.promptEnableProdVerify(item)
        }
        enableVerifyBtn.chip(PanelStyle.amber, selected: meta?.needsProdVerify == true && !verifyResolved)

        let passVerifyBtn = ActionButton("核验已通过") { [weak self] in
            self?.promptCompleteProdVerify(item)
        }
        passVerifyBtn.chip(PanelStyle.teal, selected: verifyRecord?.status == "done")

        body.addArrangedSubview(stack([verifyExemptBtn, enableVerifyBtn, passVerifyBtn, spacer()], horizontal: true, spacing: 6))

        fillWidth(body)
        addDocumentView(FrostedSurface(body, accent: verifyDue ? PanelStyle.red : (prepResolved && verifyResolved ? PanelStyle.teal : PanelStyle.amber), inset: 12))
    }

    private func runReleaseAnalysis(for item: Requirement?, overwrite: Bool = false) {
        if let item {
            guard !analyzingRelease.contains(item.id) else { return }
            analyzingRelease.insert(item.id)
            showNotice("正在智能识别「\(item.title)」的 DMS / 环境变量与发版依赖…")
        } else {
            guard !analyzingIteration else { return }
            analyzingIteration = true
            showNotice("正在扫描当前迭代全部未完结需求并同步飞书发版文档…")
        }
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        let reqID = item?.id
        let version = iterationSelection.version ?? "all"
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                var fields: [String: Any] = ["overwrite": overwrite]
                if let reqID { fields["id"] = reqID } else { fields["version"] = version }
                return try bridge.request("analyzeReleasePrep", fields: fields)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if let reqID { self.analyzingRelease.remove(reqID) } else { self.analyzingIteration = false }
                switch result {
                case .success(let data):
                    let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                    let count = obj?["count"] as? Int ?? 1
                    let conflicts = (obj?["conflicts"] as? [[String: Any]])?.count ?? 0
                    let conflictHint = conflicts > 0 ? "，发现 \(conflicts) 项跨需求 DDL 冲突！" : ""
                    let docError = obj?["releaseDocError"] as? String
                    let docAction = obj?["releaseDocAction"] as? String
                    let docHint: String = {
                        if let docError, !docError.isEmpty { return "；飞书发版文档同步失败：\(docError)" }
                        if docAction == "created" { return "，已生成飞书发版文档" }
                        if docAction == "updated" { return "，已更新飞书发版文档" }
                        return ""
                    }()
                    let isWarning = conflicts > 0 || (docError != nil && !(docError?.isEmpty ?? true))
                    self.showNotice("智能识别完成（已更新 \(count) 项需求\(conflictHint)\(docHint)）。", warning: isWarning)
                    self.refresh(includeBridge: true)
                    if self.showingReleaseOverview { self.loadReleaseSummary() }
                case .failure(let error):
                    self.showNotice("智能识别失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func setupReleaseMonitor() {
        guard !settingUpMonitor else { return }
        settingUpMonitor = true
        let version = iterationSelection.version ?? "all"
        let versionLabel = (version != "all" && !version.isEmpty) ? "SOM-\(version)" : "全部迭代"
        showNotice("正在为 \(versionLabel) 拉飞书监控群并向 som-radar 配置灰度/生产与数据核对监控规则…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request("setupReleaseMonitor", fields: ["version": version])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.settingUpMonitor = false
                switch result {
                case .success(let data):
                    let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                    let chatAction = obj?["chatAction"] as? String
                    let switchedFrom = obj?["switchedFromVersion"] as? String
                    let dataVerifyCount = obj?["dataVerifyCount"] as? Int ?? 0
                    let isPreRelease = obj?["isPreRelease"] as? Bool ?? false
                    let actionHint: String = {
                        if let from = switchedFrom, !from.isEmpty {
                            return "已从 SOM-\(from) 原地覆盖切换至本迭代（复用原飞书群与同一条规则）"
                        }
                        return chatAction == "created" ? "已新建飞书告警群并创建固定监控规则" : "已复用飞书告警群并原地更新监控规则"
                    }()
                    let verifyHint = dataVerifyCount > 0 ? "（含数据核对 \(dataVerifyCount) 项）" : ""
                    let stageHint = isPreRelease ? "；当前尚未到上线日，规则默认暂停" : ""
                    self.showNotice("监控机器人配置完成：\(actionHint)\(verifyHint)\(stageHint)。")
                    self.loadReleaseSummary()
                case .failure(let error):
                    self.showNotice("添加监控机器人失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func toggleReleaseMonitor(stage: String, label: String) {
        guard !togglingMonitor else { return }
        togglingMonitor = true
        let version = iterationSelection.version ?? "all"
        let enabled = stage == "gray" || stage == "full"
        showNotice("正在切换为「\(label)」…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request("toggleReleaseMonitor", fields: ["version": version, "stage": stage, "enabled": enabled])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.togglingMonitor = false
                switch result {
                case .success:
                    self.showNotice("已切换本迭代监控规则为「\(label)」。")
                    self.loadReleaseSummary()
                case .failure(let error):
                    self.showNotice("切换监控阶段失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func patchReleaseMeta(_ item: Requirement, patch: [String: Any], successMessage: String) {
        let bridge = self.bridge, workspace = configuration.workspace
        let reqID = item.id
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request("updateReleaseMeta", fields: ["id": reqID, "patch": patch])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success:
                    self.showNotice(successMessage)
                    self.refresh(includeBridge: true)
                    if self.showingReleaseOverview { self.loadReleaseSummary() }
                case .failure(let error):
                    self.showNotice("更新上线信息失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    private func makeLabeledField(label: String, initial: String?, placeholder: String) -> (NSView, NSTextField) {
        let title = text(label, size: 11, weight: .medium, color: .secondaryLabelColor)
        let field = NSTextField(string: initial ?? "")
        field.placeholderString = placeholder
        field.translatesAutoresizingMaskIntoConstraints = false
        field.widthAnchor.constraint(equalToConstant: 310).isActive = true
        let row = stack([title, field], spacing: 3)
        return (row, field)
    }

    private func promptEditReleaseNotes(_ item: Requirement) {
        let meta = item.releaseMeta
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "编辑上线前准备说明"
        alert.informativeText = "填写 SQL/DMS 工单号、轻舟配置确认项、多服务发版顺序或回滚预案，会在「发版总览」中自动汇总。"
        let (r1, sqlField) = makeLabeledField(label: "SQL / DMS 工单与脚本", initial: meta?.sqlNote, placeholder: "如：DMS#12345，需在发布前执行")
        let (r2, cfgField) = makeLabeledField(label: "轻舟配置确认 / 环境变量", initial: meta?.configNote, placeholder: "如：feature.xxx.enabled=true")
        let (r3, ordField) = makeLabeledField(label: "服务 / 前端依赖顺序", initial: meta?.orderNote, placeholder: "如：先发 erp-mall-read，再发前端")
        let (r4, rbkField) = makeLabeledField(label: "回滚预案", initial: meta?.rollbackNote, placeholder: "如：轻舟回滚上一版本并关闭灰度开关")
        let accessory = stack([r1, r2, r3, r4], spacing: 8)
        accessory.frame = NSRect(x: 0, y: 0, width: 320, height: 205)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "取消")
        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }
        var patch: [String: Any] = [
            "sqlNote": sqlField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "configNote": cfgField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "orderNote": ordField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "rollbackNote": rbkField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        if !sqlField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (meta?.sqlCheck == nil || meta?.sqlCheck == "pending") {
            patch["sqlCheck"] = "done"
        }
        if !cfgField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (meta?.configCheck == nil || meta?.configCheck == "pending") {
            patch["configCheck"] = "done"
        }
        if !ordField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (meta?.orderCheck == nil || meta?.orderCheck == "pending") {
            patch["orderCheck"] = "done"
        }
        if !rbkField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (meta?.rollbackCheck == nil || meta?.rollbackCheck == "pending") {
            patch["rollbackCheck"] = "done"
        }
        patchReleaseMeta(item, patch: patch, successMessage: "已保存上线前准备说明。")
    }

    private func promptRecordProdRelease(_ item: Requirement) {
        let meta = item.releaseMeta
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "登记生产发布记录"
        alert.informativeText = "仅在本地记录生产版本、发布时间与发布单号，不会自动执行生产发布。"
        let formatter = DateFormatter(); formatter.dateFormat = "yyyy-MM-dd HH:mm"
        let nowStr = formatter.string(from: Date())
        let (r1, verField) = makeLabeledField(label: "生产版本 / Tag / 镜像号", initial: meta?.prodVersion, placeholder: "如：v20261203.1 或 commit hash")
        let (r2, timeField) = makeLabeledField(label: "上线时间", initial: meta?.prodReleasedAt ?? nowStr, placeholder: "yyyy-MM-dd HH:mm")
        let (r3, ticketField) = makeLabeledField(label: "轻舟发布单 / 备注（可选）", initial: meta?.releaseTicket, placeholder: "如：轻舟单号或灰度说明")
        let accessory = stack([r1, r2, r3], spacing: 8)
        accessory.frame = NSRect(x: 0, y: 0, width: 320, height: 155)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "登记")
        alert.addButton(withTitle: "取消")
        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }
        let patch: [String: Any] = [
            "prodVersion": verField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "prodReleasedAt": timeField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "releaseTicket": ticketField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        patchReleaseMeta(item, patch: patch, successMessage: "已登记生产版本信息。")
    }

    private func promptEnableProdVerify(_ item: Requirement) {
        let meta = item.releaseMeta
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "开启上线后数据与流量核验"
        alert.informativeText = "设置复查提醒时间与核验重点（如 DMS 核数 SQL / Grafana 指标）；到期后列表将显示「待线上复查」角标。"
        let formatter = DateFormatter(); formatter.dateFormat = "yyyy-MM-dd HH:mm"
        let defaultRemind = formatter.string(from: Date().addingTimeInterval(3600 * 2))
        let (r1, remindField) = makeLabeledField(label: "计划复查时间", initial: meta?.prodVerifyRemindAt ?? defaultRemind, placeholder: "yyyy-MM-dd HH:mm")
        let (r2, noteField) = makeLabeledField(label: "核验关注点（DMS / Grafana）", initial: meta?.prodVerifyNote, placeholder: "如：核对生产补货单字段及接口错误率")
        let accessory = stack([r1, r2], spacing: 8)
        accessory.frame = NSRect(x: 0, y: 0, width: 320, height: 108)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "开启提醒")
        alert.addButton(withTitle: "取消")
        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }
        let patch: [String: Any] = [
            "needsProdVerify": true,
            "prodVerifyRemindAt": remindField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            "prodVerifyNote": noteField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        patchReleaseMeta(item, patch: patch, successMessage: "已开启线上核验提醒。")
    }

    private func promptCompleteProdVerify(_ item: Requirement) {
        let meta = item.releaseMeta
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "标记第14步线上核验通过"
        alert.informativeText = "简要记录本次线上 DMS 只读核数或 Grafana 日志/指标巡检结论。"
        let (r1, evidenceField) = makeLabeledField(label: "核验依据", initial: meta?.prodVerifyNote, placeholder: "如：DMS 核数一致，Grafana 连续30分钟无异常")
        let accessory = stack([r1], spacing: 6)
        accessory.frame = NSRect(x: 0, y: 0, width: 320, height: 54)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "确认通过")
        alert.addButton(withTitle: "取消")
        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }
        let evidence = evidenceField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        var patch: [String: Any] = ["markProdVerifyDone": true]
        if !evidence.isEmpty {
            patch["prodVerifyNote"] = evidence
            patch["prodVerifyEvidence"] = evidence
        }
        patchReleaseMeta(item, patch: patch, successMessage: "第14步线上核验已标记通过。")
    }

    private func promptManualComplete(_ item: Requirement) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "一键完成「\(item.title)」"
        alert.informativeText = "在工作台本地将本需求归入已完成：保留所有已执行步骤的真实记录（不会伪造未跑步骤），刷新飞书也不会被冲回，且随时可点「撤销完成」无损恢复。"

        let reasons = [
            "已上线收尾",
            "飞书节点滞后，实际已结束",
            "需求取消或合并",
            "已转交他人跟进",
        ]
        let pickerLabel = text("完结原因", size: 11, weight: .medium, color: .secondaryLabelColor)
        let picker = NSPopUpButton()
        picker.addItems(withTitles: reasons)
        picker.translatesAutoresizingMaskIntoConstraints = false
        picker.widthAnchor.constraint(equalToConstant: 310).isActive = true

        let (noteRow, noteField) = makeLabeledField(label: "补充备注（可选）", initial: nil, placeholder: "如：已随 1209 发版上线并核验无异常")
        let accessory = stack([pickerLabel, picker, noteRow], spacing: 6)
        accessory.frame = NSRect(x: 0, y: 0, width: 320, height: 108)
        alert.accessoryView = accessory
        alert.addButton(withTitle: "确认一键完成")
        alert.addButton(withTitle: "取消")

        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }

        let reason = picker.selectedItem?.title ?? reasons[0]
        let note = noteField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let bridge = self.bridge, workspace = configuration.workspace
        let reqID = item.id
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request("manualComplete", fields: ["id": reqID, "reason": reason, "note": note])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success:
                    self.showNotice("已一键完成「\(item.title)」（\(reason)），可在详情随时撤销。")
                    self.refresh(includeBridge: true)
                case .failure(let error):
                    self.showNotice("一键完成失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    private func reopenManuallyCompleted(_ item: Requirement) {
        let bridge = self.bridge, workspace = configuration.workspace
        let reqID = item.id
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> Data in
                try bridge.ensureRunning(workspace: workspace)
                return try bridge.request("reopenRequirement", fields: ["id": reqID])
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch result {
                case .success:
                    self.showNotice("已撤销「\(item.title)」的人工完结，恢复原真实进度。")
                    self.refresh(includeBridge: true)
                case .failure(let error):
                    self.showNotice("撤销完成失败：\(error.localizedDescription)", warning: true)
                }
            }
        }
    }

    private func runCleanupScan(for item: Requirement) {
        guard !scanningCleanup.contains(item.id) else { return }
        scanningCleanup.insert(item.id)
        showNotice("正在只读扫描本需求的本地 Worktree 与已合入分支…")
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        let reqID = item.id
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> CleanupScanResult in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("scanCleanup", fields: ["id": reqID])
                return try JSONDecoder().decode(CleanupScanResult.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.scanningCleanup.remove(reqID)
                switch result {
                case .success(let scan):
                    self.cleanupScans[reqID] = scan
                    self.showNotice(scan.safeCount > 0 ? "扫描完成：发现 \(scan.safeCount) 项已合入且干净的可安全清理项。" : "扫描完成：暂无可自动清理的已合入项。")
                case .failure(let error):
                    self.showNotice("清理扫描失败：\(error.localizedDescription)", warning: true)
                }
                self.render()
            }
        }
    }

    private func confirmAndRunCleanup(for item: Requirement, scan: CleanupScanResult) {
        let safeWorktrees = scan.worktrees.filter(\.safeToClean)
        let safeBranches = scan.branches.filter(\.safeToClean)
        guard !safeWorktrees.isEmpty || !safeBranches.isEmpty else {
            showNotice("当前没有符合安全条件的清理项。")
            return
        }
        var lines: [String] = ["仅清理已合入基线/迭代分支且工作区完全干净的项（不使用 --force / -D，执行前会再次实时复核）："]
        for wt in safeWorktrees {
            lines.append("• 移除 Worktree：[\(wt.repo)] \(wt.path)")
        }
        for br in safeBranches {
            lines.append("• 删除本地分支：[\(br.repo)] \(br.branch)")
        }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "确认清理 \(safeWorktrees.count + safeBranches.count) 项本地残留？"
        alert.informativeText = lines.joined(separator: "\n")
        alert.addButton(withTitle: "确认安全清理")
        alert.addButton(withTitle: "取消")
        onModalPresentationChanged?(true)
        let res = alert.runModal()
        onModalPresentationChanged?(false)
        guard res == .alertFirstButtonReturn else { return }

        runningCleanup.insert(item.id)
        render()
        let bridge = self.bridge, workspace = configuration.workspace
        let reqID = item.id
        let wtPaths = safeWorktrees.map(\.path)
        let brNames = safeBranches.map(\.branch)
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { () -> CleanupRunResult in
                try bridge.ensureRunning(workspace: workspace)
                let data = try bridge.request("runCleanup", fields: [
                    "id": reqID,
                    "worktrees": wtPaths,
                    "branches": brNames,
                ])
                return try JSONDecoder().decode(CleanupRunResult.self, from: data)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.runningCleanup.remove(reqID)
                switch result {
                case .success(let report):
                    let count = report.cleanedWorktrees.count + report.cleanedBranches.count
                    if report.errors.isEmpty {
                        self.showNotice("安全清理完成：共清理 \(count) 项本地残留。")
                    } else {
                        self.showNotice("已清理 \(count) 项，\(report.errors.count) 项已跳过：\(report.errors.first ?? "")", warning: true)
                    }
                    self.runCleanupScan(for: item)
                case .failure(let error):
                    self.showNotice("清理执行失败：\(error.localizedDescription)", warning: true)
                    self.render()
                }
            }
        }
    }

    @objc func revealData() { NSWorkspace.shared.open(URL(fileURLWithPath: configuration.workspace + "/.local", isDirectory: true)) }
    @objc func quitApp() { onQuit?() }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate {
    var statusItem: NSStatusItem!
    let popover = NSPopover()
    var controller: WorkbenchController!
    var idleTimer: Timer?
    var visibleTimer: Timer?
    var previewWindow: NSWindow?
    var isPresentingModal = false
    var globalClickMonitor: Any?
    var localKeyMonitor: Any?
    var resignActiveObserver: NSObjectProtocol?

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "迭代工作台")
        appMenu.addItem(withTitle: "退出迭代工作台", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSResponder.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApplication.shared.mainMenu = mainMenu
    }

    private func installDismissMonitors() {
        removeDismissMonitors()
        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.popover.isShown, !self.isPresentingModal else { return }
                let clickPoint = NSEvent.mouseLocation
                if let buttonWindow = self.statusItem?.button?.window, buttonWindow.frame.contains(clickPoint) {
                    return
                }
                if let popoverWindow = self.popover.contentViewController?.view.window, popoverWindow.frame.contains(clickPoint) {
                    return
                }
                self.popover.performClose(nil)
            }
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            guard let self, self.popover.isShown, !self.isPresentingModal else { return event }
            if event.keyCode == 53 {
                let firstResponder = self.popover.contentViewController?.view.window?.firstResponder
                if !(firstResponder is NSTextView) {
                    self.popover.performClose(nil)
                    return nil
                }
            }
            return event
        }
        resignActiveObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.popover.isShown, !self.isPresentingModal else { return }
                self.popover.performClose(nil)
            }
        }
    }

    private func removeDismissMonitors() {
        if let monitor = globalClickMonitor {
            NSEvent.removeMonitor(monitor)
            globalClickMonitor = nil
        }
        if let monitor = localKeyMonitor {
            NSEvent.removeMonitor(monitor)
            localKeyMonitor = nil
        }
        if let observer = resignActiveObserver {
            NotificationCenter.default.removeObserver(observer)
            resignActiveObserver = nil
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        guard let configURL = Bundle.main.url(forResource: "configuration", withExtension: "json"),
              let workflowURL = Bundle.main.url(forResource: "workflow", withExtension: "json"),
              let config = try? JSONDecoder().decode(AppConfiguration.self, from: Data(contentsOf: configURL)),
              let workflow = try? JSONDecoder().decode([WorkflowStep].self, from: Data(contentsOf: workflowURL)) else {
            NSApplication.shared.terminate(nil); return
        }
        controller = WorkbenchController(configuration: config, workflow: workflow)
        controller.onStatusChanged = { [weak self] items, workingSummary in
            guard let button = self?.statusItem?.button else { return }
            let pending = items.filter { $0.inIteration && !$0.complete(workflow) }
            let actionable = pending.filter { $0.derivedState(workflow).actionable }.count
            let working = workingSummary.isConnected ? workingSummary.totalWorkingCount : 0
            if working > 0 {
                button.attributedTitle = NSAttributedString(
                    string: " \(working)工作中",
                    attributes: [
                        .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold),
                        .foregroundColor: NSColor.labelColor,
                    ]
                )
                button.setAccessibilityLabel("迭代工作台，\(working) 个任务正在工作，\(pending.count) 项待推进")
            } else {
                button.attributedTitle = NSAttributedString()
                button.title = " 0工作中"
                button.setAccessibilityLabel("迭代工作台，0 个任务工作中，\(pending.count) 项待推进")
            }
            button.toolTip = workingSummary.menuBarTooltip(pendingCount: pending.count, actionableCount: actionable)
        }
        controller.onQuit = { NSApplication.shared.terminate(nil) }
        controller.onLayoutChanged = { [weak self] in
            DispatchQueue.main.async { [weak self] in self?.stabilizePanelSize() }
        }
        controller.onModalPresentationChanged = { [weak self] presenting in
            guard let self else { return }
            self.isPresentingModal = presenting
            self.popover.behavior = presenting ? .applicationDefined : .transient
        }
        controller.onRequestClosePopover = { [weak self] in
            self?.popover.performClose(nil)
        }
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.autosaveName = "IterationWorkbenchMenu"
        if let button = statusItem.button {
            let image = NSImage(systemSymbolName: "checklist", accessibilityDescription: "迭代工作台")
            image?.isTemplate = true; button.image = image; button.imagePosition = .imageLeading
            button.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
            button.setAccessibilityLabel("迭代工作台"); button.target = self; button.action = #selector(togglePopover)
        }
        popover.contentViewController = controller
        popover.contentSize = PanelStyle.size
        controller.preferredContentSize = popover.contentSize
        popover.behavior = .transient; popover.delegate = self; popover.animates = false
        controller.refresh(includeBridge: true, allowBridgeRecovery: true)
        idleTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !self.popover.isShown else { return }
                self.controller.refresh(includeBridge: true, allowBridgeRecovery: false)
            }
        }
        idleTimer?.tolerance = 3
        if Bundle.main.object(forInfoDictionaryKey: "WorkbenchUIPreview") as? Bool == true {
            // A development window lets UI tools inspect the same controller;
            // the installed app continues to use the status-bar popover.
            controller.isPanelVisible = true
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: PanelStyle.size), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "迭代工作台 · 界面验证"; window.contentViewController = controller
            window.contentMinSize = PanelStyle.size; window.contentMaxSize = PanelStyle.size
            window.center(); window.makeKeyAndOrderFront(nil); previewWindow = window
            NSApplication.shared.activate(ignoringOtherApps: true)
            controller.refresh(includeBridge: true)
        } else {
            // A manual app launch shows the compact panel; closing it leaves
            // the status item running, without a Dock window.
            DispatchQueue.main.async { [weak self] in self?.togglePopover() }
        }
    }
    @objc func togglePopover() {
        guard let button = statusItem.button else { return }
        if popover.isShown { popover.performClose(nil) }
        else {
            stabilizePanelSize()
            NSApplication.shared.activate(ignoringOtherApps: true)
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
        }
    }
    func stabilizePanelSize() {
        let size = PanelStyle.size
        controller.preferredContentSize = size
        if popover.contentSize != size { popover.contentSize = size }
    }
    func popoverWillShow(_ notification: Notification) {
        stabilizePanelSize()
        installDismissMonitors()
        controller.isPanelVisible = true
        if controller.pendingRender { controller.render() }
        controller.refresh(includeBridge: true)
        visibleTimer?.invalidate()
        visibleTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in self?.controller.refresh(includeBridge: true) }
        }
        visibleTimer?.tolerance = 1
    }
    func popoverDidClose(_ notification: Notification) {
        removeDismissMonitors()
        controller.isPanelVisible = false
        visibleTimer?.invalidate(); visibleTimer = nil
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !popover.isShown { togglePopover() }; return true
    }
}

@MainActor
private final class FloatingToast {
    private static var panel: NSPanel?
    private static var dismissWork: DispatchWorkItem?

    static func show(_ message: String, duration: TimeInterval = 2.6) {
        dismissWork?.cancel()
        panel?.orderOut(nil)

        let label = NSTextField(labelWithString: message)
        label.font = .systemFont(ofSize: 12, weight: .medium)
        label.textColor = .labelColor
        label.lineBreakMode = .byTruncatingMiddle
        label.maximumNumberOfLines = 1
        label.translatesAutoresizingMaskIntoConstraints = false

        let effect = NSVisualEffectView()
        effect.material = .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 10
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 0.75
        effect.layer?.borderColor = NSColor.separatorColor.cgColor
        effect.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: 14),
            label.trailingAnchor.constraint(equalTo: effect.trailingAnchor, constant: -14),
            label.topAnchor.constraint(equalTo: effect.topAnchor, constant: 9),
            label.bottomAnchor.constraint(equalTo: effect.bottomAnchor, constant: -9),
        ])

        let fittedWidth = min(max(label.fittingSize.width + 32, 220), 480)
        let size = NSSize(width: fittedWidth, height: 34)
        let screenFrame = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let origin = NSPoint(x: screenFrame.maxX - size.width - 18, y: screenFrame.maxY - size.height - 12)

        let hud = NSPanel(
            contentRect: NSRect(origin: origin, size: size),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        hud.level = .statusBar
        hud.isOpaque = false
        hud.backgroundColor = .clear
        hud.hasShadow = true
        hud.ignoresMouseEvents = true
        hud.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        hud.contentView = effect
        hud.orderFrontRegardless()
        panel = hud

        let work = DispatchWorkItem { [weak hud] in
            hud?.orderOut(nil)
            if panel === hud { panel = nil }
        }
        dismissWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }
}

private enum AntigravityNavigator {
    private static func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
        var ref: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, name as CFString, &ref) == .success ? ref : nil
    }

    private static func axURL(_ el: AXUIElement) -> String {
        guard let raw = axAttr(el, kAXURLAttribute) else { return "" }
        if let url = raw as? URL { return url.absoluteString }
        return (raw as? String) ?? ""
    }

    private static func axText(_ el: AXUIElement) -> String {
        for key in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] {
            if let value = axAttr(el, key) as? String, !value.isEmpty { return value }
        }
        return ""
    }

    private static func findMainWebArea(in axApp: AXUIElement) -> AXUIElement? {
        guard let windows = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] else { return nil }
        var fallback: AXUIElement?
        for win in windows {
            var queue: [(AXUIElement, Int)] = [(win, 0)]
            var index = 0
            while index < queue.count && index < 200 {
                let (el, depth) = queue[index]; index += 1
                let role = axAttr(el, kAXRoleAttribute) as? String ?? ""
                if role == "AXWebArea" {
                    let url = axURL(el)
                    let title = axAttr(el, kAXTitleAttribute) as? String ?? ""
                    if url.contains("/c/") || title.contains("Antigravity") { return el }
                    if fallback == nil { fallback = el }
                    continue
                }
                if depth < 12, let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
                    for kid in kids { queue.append((kid, depth + 1)) }
                }
            }
        }
        return fallback
    }

    private static func scanWebArea(_ webArea: AXUIElement, threadId: String) -> (link: AXUIElement?, searchButton: AXUIElement?) {
        let targetPath = "/c/\(threadId)"
        var queue: [(AXUIElement, Int)] = [(webArea, 0)]
        var index = 0
        var searchButton: AXUIElement?
        while index < queue.count && index < 8000 {
            let (el, depth) = queue[index]; index += 1
            let role = axAttr(el, kAXRoleAttribute) as? String ?? ""
            if role == "AXLink" && axURL(el).contains(targetPath) {
                return (el, searchButton)
            }
            if searchButton == nil && role == "AXButton" {
                let text = axText(el)
                if text == "Search Conversations" || text == "搜索会话" {
                    searchButton = el
                }
            }
            if depth < 24, let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
                for kid in kids { queue.append((kid, depth + 1)) }
            }
        }
        return (nil, searchButton)
    }

    private static func findSearchMatch(_ webArea: AXUIElement, threadId: String, title: String) -> AXUIElement? {
        let targetPath = "/c/\(threadId)"
        let normalizedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        var queue: [(AXUIElement, Int)] = [(webArea, 0)]
        var index = 0
        var titleCandidate: AXUIElement?
        while index < queue.count && index < 8000 {
            let (el, depth) = queue[index]; index += 1
            let role = axAttr(el, kAXRoleAttribute) as? String ?? ""
            if role == "AXLink" && axURL(el).contains(targetPath) {
                return el
            }
            if titleCandidate == nil && !normalizedTitle.isEmpty && (role == "AXLink" || role == "AXButton") {
                let text = axText(el)
                if text == normalizedTitle || text.contains(normalizedTitle) {
                    titleCandidate = el
                }
            }
            if depth < 24, let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
                for kid in kids { queue.append((kid, depth + 1)) }
            }
        }
        return titleCandidate
    }

    private static func pasteIntoFocusedField(_ text: String, preserveClipboard: Bool) {
        let previousText = preserveClipboard ? DispatchQueue.main.sync { NSPasteboard.general.string(forType: .string) } : nil
        DispatchQueue.main.sync {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        }
        let source = CGEventSource(stateID: .hidSystemState)
        let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: true)
        cmdDown?.flags = .maskCommand
        let vDown = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: true)
        vDown?.flags = .maskCommand
        let vUp = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: false)
        vUp?.flags = .maskCommand
        let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: false)
        cmdDown?.post(tap: .cgSessionEventTap)
        usleep(16_000)
        vDown?.post(tap: .cgSessionEventTap)
        usleep(30_000)
        vUp?.post(tap: .cgSessionEventTap)
        usleep(16_000)
        cmdUp?.post(tap: .cgSessionEventTap)
        if preserveClipboard, let previousText {
            usleep(140_000)
            DispatchQueue.main.async {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(previousText, forType: .string)
            }
        }
    }

    static func focusConversation(
        threadId: String,
        title: String,
        preserveClipboard: Bool,
        completion: @escaping @MainActor @Sendable (Bool, String) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.14) {
            func finish(_ ok: Bool, _ reason: String) {
                Task { @MainActor in completion(ok, reason) }
            }
            guard AXIsProcessTrusted() else {
                finish(false, "needs_accessibility")
                return
            }
            guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.antigravity")
                .first(where: { $0.activationPolicy == .regular }) else {
                finish(false, "not_running")
                return
            }
            let axApp = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

            var webArea: AXUIElement?
            for _ in 0..<10 {
                if let found = findMainWebArea(in: axApp) { webArea = found; break }
                usleep(100_000)
            }
            guard let web = webArea else {
                finish(false, "no_webarea")
                return
            }
            if axURL(web).contains("/c/\(threadId)") {
                finish(true, "already_open")
                return
            }

            // Fast path: click the exact /c/<threadId> AXLink directly in Antigravity's sidebar.
            let scan = scanWebArea(web, threadId: threadId)
            if let link = scan.link {
                _ = AXUIElementPerformAction(link, "AXScrollToVisible" as CFString)
                if AXUIElementPerformAction(link, kAXPressAction as CFString) == .success {
                    finish(true, "sidebar_link")
                    return
                }
            }

            // Fallback path: open Antigravity's "Search Conversations", filter by title, and press the match.
            if let searchBtn = scan.searchButton, !title.isEmpty,
               AXUIElementPerformAction(searchBtn, kAXPressAction as CFString) == .success {
                usleep(220_000)
                var setViaAX = false
                if let focused = axAttr(axApp, kAXFocusedUIElementAttribute) {
                    let focusedEl = focused as! AXUIElement
                    if (axAttr(focusedEl, kAXRoleAttribute) as? String) == "AXTextField" {
                        if AXUIElementSetAttributeValue(focusedEl, kAXValueAttribute as CFString, title as CFTypeRef) == .success {
                            let current = axAttr(focusedEl, kAXValueAttribute) as? String ?? ""
                            setViaAX = current == title
                        }
                    }
                }
                if !setViaAX {
                    pasteIntoFocusedField(title, preserveClipboard: preserveClipboard)
                }
                for _ in 0..<6 {
                    usleep(140_000)
                    if let match = findSearchMatch(web, threadId: threadId, title: title) {
                        if AXUIElementPerformAction(match, kAXPressAction as CFString) == .success {
                            finish(true, "search_match")
                            return
                        }
                    }
                }
            }
            finish(false, "not_found")
        }
    }
}

@main
struct WorkbenchMenuApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        let preview = Bundle.main.object(forInfoDictionaryKey: "WorkbenchUIPreview") as? Bool == true
        app.setActivationPolicy(preview ? .regular : .accessory)
        let delegate = AppDelegate(); app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
