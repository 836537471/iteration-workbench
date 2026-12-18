import Cocoa
import ApplicationServices
import Foundation

struct CliResult: Codable {
    var ok: Bool
    var action: String
    var focused: Bool?
    var sent: Bool?
    var created: Bool?
    var moved: Bool?
    var workspace: String?
    var sessionId: String?
    var title: String?
    var matchedBy: String?
    var error: String?
}

func emit(_ res: CliResult, exitCode: Int32 = 0) -> Never {
    let enc = JSONEncoder()
    enc.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? enc.encode(res), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
    exit(exitCode)
}

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var ref: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &ref) == .success ? ref : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String {
    guard let v = axAttr(el, name) else { return "" }
    if let s = v as? String { return s }
    if let u = v as? URL { return u.absoluteString }
    return ""
}

func axText(_ el: AXUIElement) -> String {
    for key in [kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue", kAXValueAttribute] {
        let s = axString(el, key)
        if !s.isEmpty { return s }
    }
    return ""
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    (axAttr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func extractSessionId(from url: String) -> String? {
    guard let range = url.range(of: #"/chat/([a-f0-9-]{36})"#, options: .regularExpression) else { return nil }
    return String(url[range]).replacingOccurrences(of: "/chat/", with: "")
}

func press(_ el: AXUIElement) -> Bool {
    AXUIElementPerformAction(el, kAXPressAction as CFString) == .success
}

func isEnabled(_ el: AXUIElement) -> Bool {
    (axAttr(el, kAXEnabledAttribute) as? Bool) ?? true
}

func elementCenter(_ el: AXUIElement) -> CGPoint? {
    guard let posVal = axAttr(el, kAXPositionAttribute),
          let sizeVal = axAttr(el, kAXSizeAttribute) else { return nil }
    var pos = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pos),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &size),
          size.width > 2, size.height > 2 else { return nil }
    return CGPoint(x: pos.x + size.width * 0.5, y: pos.y + size.height * 0.5)
}

func clickPoint(_ pt: CGPoint) {
    let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
    let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
    down?.post(tap: .cghidEventTap)
    usleep(35_000)
    up?.post(tap: .cghidEventTap)
}

func focusEl(_ el: AXUIElement) {
    AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    _ = press(el)
    if let pt = elementCenter(el) {
        clickPoint(pt)
    }
}

func sendKey(_ keyCode: CGKeyCode, cmd: Bool = false) {
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true)
    let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
    if cmd {
        down?.flags = .maskCommand
        up?.flags = .maskCommand
    }
    down?.post(tap: .cghidEventTap)
    usleep(30_000)
    up?.post(tap: .cghidEventTap)
}

func forceBringToFront(_ app: NSRunningApplication, axApp: AXUIElement) {
    app.activate(options: [.activateAllWindows])
    if let wins = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], let first = wins.first {
        AXUIElementPerformAction(first, kAXRaiseAction as CFString)
    }
    usleep(140_000)
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        if let bid = app.bundleIdentifier, !bid.isEmpty {
            proc.arguments = ["-e", "tell application id \"\(bid)\" to activate"]
        } else {
            proc.arguments = ["-e", "tell application \"Qoder\" to activate"]
        }
        proc.standardOutput = Pipe()
        proc.standardError = Pipe()
        try? proc.run()
        proc.waitUntilExit()
        usleep(220_000)
    }
}

func readComposerText(_ el: AXUIElement) -> String {
    var parts: [String] = []
    let direct = axString(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
    if !direct.isEmpty { parts.append(direct) }
    var queue: [(AXUIElement, Int)] = axChildren(el).map { ($0, 1) }
    var idx = 0
    while idx < queue.count && idx < 400 {
        let (cur, d) = queue[idx]; idx += 1
        let role = axString(cur, kAXRoleAttribute)
        if role == "AXStaticText" || role == "AXTextArea" || role == "AXTextField" {
            let v = axString(cur, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            if !v.isEmpty { parts.append(v) }
        }
        if d < 8 {
            for k in axChildren(cur) { queue.append((k, d + 1)) }
        }
    }
    return parts.joined(separator: "\n")
}

func triggerMenuPaste(_ axApp: AXUIElement) -> Bool {
    guard let menuBar = axAttr(axApp, kAXMenuBarAttribute) else { return false }
    let barEl = menuBar as! AXUIElement
    for topItem in axChildren(barEl) {
        let title = axText(topItem).lowercased()
        if title == "edit" || title == "编辑" {
            for subMenu in axChildren(topItem) {
                for item in axChildren(subMenu) {
                    let itemTitle = axText(item).lowercased()
                    if itemTitle == "paste" || itemTitle == "粘贴" {
                        if press(item) { return true }
                    }
                }
            }
        }
    }
    return false
}

func pasteText(_ text: String, axApp: AXUIElement? = nil, useMenuFallback: Bool = false, preserveClipboard: Bool = true) {
    let pb = NSPasteboard.general
    let prev = preserveClipboard ? pb.string(forType: .string) : nil
    pb.clearContents()
    pb.setString(text, forType: .string)
    usleep(80_000)
    if useMenuFallback, let ax = axApp, triggerMenuPaste(ax) {
        usleep(320_000)
    } else {
        sendKey(0x09, cmd: true) // Cmd+V
        usleep(320_000)
    }
    if preserveClipboard, let prev {
        pb.clearContents()
        pb.setString(prev, forType: .string)
    }
}

func isQoderApp(_ app: NSRunningApplication) -> Bool {
    if let bid = app.bundleIdentifier?.lowercased(), bid.contains("qoder") { return true }
    if let name = app.localizedName?.lowercased(), name == "qoder" || name == "qoder app" { return true }
    return false
}

func ensureQoderApp() -> NSRunningApplication? {
    if let running = NSWorkspace.shared.runningApplications.first(where: isQoderApp) {
        running.activate(options: [.activateAllWindows])
        return running
    }
    let candidates = [
        "/Applications/Qoder.app",
        NSHomeDirectory() + "/Applications/Qoder.app",
    ]
    for path in candidates where FileManager.default.fileExists(atPath: path) {
        let url = URL(fileURLWithPath: path)
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let sem = DispatchSemaphore(value: 0)
        var launched: NSRunningApplication?
        NSWorkspace.shared.openApplication(at: url, configuration: config) { app, _ in
            launched = app
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 6)
        usleep(1_400_000)
        return launched ?? NSWorkspace.shared.runningApplications.first(where: isQoderApp)
    }
    return nil
}

struct QoderScan {
    var webAreaUrl: String = ""
    var taskLinks: [(el: AXUIElement, text: String, url: String, sessionId: String?)] = []
    var taskMenuButtons: [(el: AXUIElement, text: String)] = []
    var menuItems: [(el: AXUIElement, text: String)] = []
    var newTaskLink: AXUIElement?
    var searchButton: AXUIElement?
    var workspaceNewButtons: [(el: AXUIElement, text: String)] = []
    var workspaceExpandButtons: [(el: AXUIElement, text: String)] = []
    var composer: AXUIElement?
    var fallbackComposer: AXUIElement?
    var sendButton: AXUIElement?
    var searchField: AXUIElement?
}

func scanQoder(_ axApp: AXUIElement) -> QoderScan {
    AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    var scan = QoderScan()
    let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    var queue: [(AXUIElement, Int)] = wins.map { ($0, 0) }
    var idx = 0
    while idx < queue.count && idx < 12000 {
        let (el, d) = queue[idx]; idx += 1
        let role = axString(el, kAXRoleAttribute)
        let sub = axString(el, kAXSubroleAttribute)
        let text = axText(el)
        let url = axString(el, kAXURLAttribute)

        if role == "AXWebArea" && !url.isEmpty && scan.webAreaUrl.isEmpty {
            scan.webAreaUrl = url
        } else if role == "AXLink" {
            if url.contains("/chat/") {
                scan.taskLinks.append((el, text, url, extractSessionId(from: url)))
            } else if scan.newTaskLink == nil && text.contains("新的任务") {
                scan.newTaskLink = el
            }
        } else if role == "AXButton" {
            if scan.searchButton == nil && text.hasPrefix("搜索") {
                scan.searchButton = el
            } else if text.contains("中新建任务") {
                scan.workspaceNewButtons.append((el, text))
            } else if text.hasPrefix("展开工作目录") {
                scan.workspaceExpandButtons.append((el, text))
            } else if scan.sendButton == nil && (text == "发送消息" || text.hasPrefix("发送消息")) {
                scan.sendButton = el
            } else if !text.isEmpty {
                scan.menuItems.append((el, text))
            }
        } else if role == "AXPopUpButton" {
            if text.contains("任务") && text.contains("操作") {
                scan.taskMenuButtons.append((el, text))
            }
        } else if role == "AXMenuItem" || role == "AXMenuButton" {
            if !text.isEmpty {
                scan.menuItems.append((el, text))
            }
        } else if role == "AXTextArea" {
            if text.contains("发送任务消息") {
                scan.composer = el
            } else if scan.fallbackComposer == nil && axAttr(el, "AXEditableAncestor") != nil {
                scan.fallbackComposer = el
            }
        } else if (role == "AXTextField" || sub == "AXSearchField") && scan.searchField == nil {
            scan.searchField = el
        }

        if d < 36 {
            for k in axChildren(el) { queue.append((k, d + 1)) }
        }
    }
    if scan.composer == nil {
        scan.composer = scan.fallbackComposer
    }
    return scan
}

func findMatchingTask(in scan: QoderScan, sessionId: String?, title: String?) -> (AXUIElement, String?, String)? {
    if let sid = sessionId, !sid.isEmpty {
        if let hit = scan.taskLinks.first(where: { $0.sessionId?.lowercased() == sid.lowercased() || $0.url.contains(sid) }) {
            return (hit.el, hit.sessionId, "url")
        }
    }
    if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
        if let hit = scan.taskLinks.first(where: { $0.text.contains(t) }) {
            return (hit.el, hit.sessionId, "title")
        }
    }
    return nil
}

func focusSession(_ axApp: AXUIElement, sessionId: String?, title: String?, sessionWorkspace: String? = nil) -> (Bool, String?, String?) {
    var scan = scanQoder(axApp)
    // 1) Already open on target session URL
    if let sid = sessionId, !sid.isEmpty,
       let activeSid = extractSessionId(from: scan.webAreaUrl),
       activeSid.lowercased() == sid.lowercased() {
        return (true, activeSid, "active_url")
    }
    // 2) Visible in sidebar links
    if let (el, sid, by) = findMatchingTask(in: scan, sessionId: sessionId, title: title) {
        _ = press(el)
        usleep(350_000)
        return (true, sid ?? sessionId, by)
    }
    // 3) Expand collapsed workspace folder containing the session (e.g. "展开工作目录 som")
    if let ws = sessionWorkspace?.trimmingCharacters(in: .whitespacesAndNewlines), !ws.isEmpty {
        let wsLower = ws.lowercased()
        if let expandBtn = scan.workspaceExpandButtons.first(where: {
            let t = $0.text.lowercased()
            return t == "展开工作目录 \(wsLower)" || t.hasSuffix(" \(wsLower)")
        }) {
            _ = press(expandBtn.el)
            usleep(380_000)
            scan = scanQoder(axApp)
            if let (el, sid, by) = findMatchingTask(in: scan, sessionId: sessionId, title: title) {
                _ = press(el)
                usleep(350_000)
                return (true, sid ?? sessionId, "expanded_\(by)")
            }
        }
    }
    // 4) Try Qoder search (Cmd+G) with live SQLite title
    let query = (title?.isEmpty == false ? title! : (sessionId ?? "")).trimmingCharacters(in: .whitespacesAndNewlines)
    if !query.isEmpty {
        if let sb = scan.searchButton { _ = press(sb) } else { sendKey(0x05, cmd: true) }
        usleep(320_000)
        pasteText(query, preserveClipboard: true)
        usleep(480_000)
        scan = scanQoder(axApp)
        if let (el, sid, _) = findMatchingTask(in: scan, sessionId: sessionId, title: title) {
            _ = press(el)
            usleep(350_000)
            return (true, sid ?? sessionId, "search")
        }
        // Quick Open search results may be keyboard-navigable rows rather than AXLinks: press Return & verify active URL
        sendKey(0x24) // Return
        usleep(450_000)
        let afterEnter = scanQoder(axApp)
        if let sid = sessionId, !sid.isEmpty,
           let activeSid = extractSessionId(from: afterEnter.webAreaUrl),
           activeSid.lowercased() == sid.lowercased() {
            return (true, activeSid, "search_enter")
        }
        sendKey(0x35) // Esc to close search dialog if still open
        usleep(120_000)
    }
    return (false, nil, nil)
}

func parseArgs() -> (String, [String: String]) {
    let args = Array(CommandLine.arguments.dropFirst())
    guard let cmd = args.first else {
        emit(CliResult(ok: false, action: "help", error: "Usage: qoder-desktop-ctl <focus|send> [--session-id <id>] [--title <t>] [--workspace <w>] [--prompt-file <p>]"), exitCode: 1)
    }
    var flags: [String: String] = [:]
    var i = 1
    while i < args.count {
        let a = args[i]
        if a.hasPrefix("--") {
            let k = String(a.dropFirst(2))
            if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                flags[k] = args[i + 1]
                i += 2
            } else {
                flags[k] = "true"
                i += 1
            }
        } else {
            i += 1
        }
    }
    return (cmd, flags)
}

guard AXIsProcessTrusted() else {
    emit(CliResult(ok: false, action: "auth", error: "缺少 macOS 辅助功能权限：请在「系统设置 → 隐私与安全性 → 辅助功能」中勾选启动工作台的终端/应用，或切换为「qodercli 后台」模式"), exitCode: 2)
}

let (cmd, flags) = parseArgs()
guard let qoderApp = ensureQoderApp() else {
    emit(CliResult(ok: false, action: cmd, error: "未找到或无法启动 /Applications/Qoder.app"), exitCode: 1)
}
usleep(250_000)
let axApp = AXUIElementCreateApplication(qoderApp.processIdentifier)
AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
forceBringToFront(qoderApp, axApp: axApp)
usleep(180_000)

if cmd == "focus" {
    let sid = flags["session-id"]
    let title = flags["title"]
    let sessionWs = flags["session-workspace"]
    let (ok, matchedSid, by) = focusSession(axApp, sessionId: sid, title: title, sessionWorkspace: sessionWs)
    emit(CliResult(ok: true, action: "focus", focused: ok, sessionId: matchedSid ?? sid, title: title, matchedBy: by ?? "activated"))
}

if cmd == "move" {
    guard let workspace = flags["workspace"]?.trimmingCharacters(in: .whitespacesAndNewlines), !workspace.isEmpty else {
        emit(CliResult(ok: false, action: "move", error: "缺少 --workspace 目标工作区名"), exitCode: 1)
    }
    let sid = flags["session-id"]
    let title = flags["title"]

    // First verify target workspace exists in sidebar (never invent or move to non-existent workspace)
    var scan = scanQoder(axApp)
    let wsExists = scan.workspaceNewButtons.contains { $0.text.lowercased().contains("在 \(workspace.lowercased()) 中新建任务") }
    if !wsExists {
        emit(CliResult(ok: true, action: "move", moved: false, workspace: workspace, sessionId: sid, title: title, matchedBy: "workspace_not_found"))
    }

    // Focus the target task so its action button is visible and matchable
    let (focused, matchedSid, _) = focusSession(axApp, sessionId: sid, title: title)
    if !focused {
        emit(CliResult(ok: true, action: "move", focused: false, moved: false, workspace: workspace, sessionId: sid, title: title, matchedBy: "task_not_found"))
    }

    scan = scanQoder(axApp)
    let taskLink = scan.taskLinks.first { $0.sessionId?.lowercased() == (matchedSid ?? sid ?? "").lowercased() }
    var rawTaskName = title ?? ""
    if let lt = taskLink?.text, let start = lt.range(of: "任务“"), let end = lt.range(of: "”", range: start.upperBound..<lt.endIndex) {
        rawTaskName = String(lt[start.upperBound..<end.lowerBound])
    }
    let menuBtn = scan.taskMenuButtons.first { btn in
        !rawTaskName.isEmpty && btn.text.contains(rawTaskName)
    } ?? scan.taskMenuButtons.first { btn in
        guard let t = title, !t.isEmpty else { return false }
        return btn.text.contains(t.prefix(16))
    }

    guard let opBtn = menuBtn else {
        emit(CliResult(ok: true, action: "move", focused: true, moved: false, workspace: workspace, sessionId: matchedSid ?? sid, title: rawTaskName, matchedBy: "menu_btn_not_found"))
    }

    _ = press(opBtn.el)
    usleep(320_000)
    var menuScan = scanQoder(axApp)

    // Step 1: find "移动" / "Move" menu item
    if let moveItem = menuScan.menuItems.first(where: { $0.text.contains("移动") || $0.text.lowercased().contains("move") }) {
        _ = press(moveItem.el)
        usleep(350_000)
        menuScan = scanQoder(axApp)
    }

    // Step 2: find target workspace menu item
    let targetWsLower = workspace.lowercased()
    if let wsChoice = menuScan.menuItems.first(where: { item in
        let t = item.text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return t == targetWsLower || t.hasPrefix("\(targetWsLower) ") || t.contains("/\(targetWsLower)")
    }) {
        _ = press(wsChoice.el)
        usleep(350_000)
        emit(CliResult(ok: true, action: "move", focused: true, moved: true, workspace: workspace, sessionId: matchedSid ?? sid, title: rawTaskName, matchedBy: "moved"))
    }

    sendKey(0x35) // Esc to dismiss menu cleanly
    emit(CliResult(ok: true, action: "move", focused: true, moved: false, workspace: workspace, sessionId: matchedSid ?? sid, title: rawTaskName, matchedBy: "workspace_item_not_found"))
}

if cmd == "send" {
    guard let promptFile = flags["prompt-file"],
          let promptText = try? String(contentsOfFile: promptFile, encoding: .utf8),
          !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        emit(CliResult(ok: false, action: "send", error: "缺少或无法读取 --prompt-file"), exitCode: 1)
    }

    let reqSid = flags["session-id"]
    let title = flags["title"]
    let workspace = flags["workspace"]
    let sessionWs = flags["session-workspace"]

    let beforeScan = scanQoder(axApp)
    let beforeIds = Set(beforeScan.taskLinks.compactMap { $0.sessionId })

    var created = false
    var targetSid: String? = nil

    if let sid = reqSid, !sid.isEmpty {
        let (found, matchedSid, _) = focusSession(axApp, sessionId: sid, title: title, sessionWorkspace: sessionWs)
        if found {
            targetSid = matchedSid ?? sid
        }
    }

    if targetSid == nil {
        created = true
        let prevActiveSid = extractSessionId(from: beforeScan.webAreaUrl)
        if let ws = workspace, !ws.isEmpty,
           let wsBtn = beforeScan.workspaceNewButtons.first(where: { $0.text.contains("在 \(ws) 中新建任务") }) {
            _ = press(wsBtn.el)
        } else if let newLink = beforeScan.newTaskLink {
            _ = press(newLink)
        } else {
            sendKey(0x2D, cmd: true) // Cmd+N
        }
        usleep(450_000)

        // Confirm Qoder actually left the previous session before pasting (prevents merging two tasks into one chat)
        if let prevSid = prevActiveSid, !prevSid.isEmpty {
            var leftPrev = false
            for attempt in 0..<6 {
                let check = scanQoder(axApp)
                let curSid = extractSessionId(from: check.webAreaUrl)
                if curSid == nil || curSid != prevSid {
                    leftPrev = true
                    break
                }
                if attempt == 2 {
                    sendKey(0x2D, cmd: true) // Fallback Cmd+N
                }
                usleep(250_000)
            }
            if !leftPrev {
                emit(CliResult(ok: false, action: "send", error: "点击新建任务后未能离开上一会话，为防止串会话已中止发送"), exitCode: 1)
            }
        }
    }

    // Locate composer textarea & paste prompt
    var composer: AXUIElement?
    var sendBtn: AXUIElement?
    for _ in 0..<8 {
        let s = scanQoder(axApp)
        composer = s.composer
        sendBtn = s.sendButton
        if composer != nil { break }
        usleep(200_000)
    }
    guard let inputEl = composer else {
        emit(CliResult(ok: false, action: "send", error: "未在 Qoder 桌面端定位到聊天输入框（发送任务消息）"), exitCode: 1)
    }

    var activeSendBtn: AXUIElement? = nil
    var pasteConfirmed = false
    for attempt in 0..<3 {
        forceBringToFront(qoderApp, axApp: axApp)
        let preScan = scanQoder(axApp)
        let curInput = preScan.composer ?? inputEl
        let beforeText = readComposerText(curInput)
        focusEl(curInput)
        usleep(180_000)
        // Attempt 0: Cmd+V; Attempt 1: AX Menu Edit->Paste; Attempt 2: Cmd+V after fresh focus
        pasteText(promptText, axApp: axApp, useMenuFallback: attempt == 1, preserveClipboard: true)
        usleep(260_000)

        let postPaste = scanQoder(axApp)
        let postInput = postPaste.composer ?? curInput
        let afterText = readComposerText(postInput)
        let textGrew = afterText.count > beforeText.count + 5 || (!afterText.isEmpty && afterText != beforeText)
        if textGrew {
            pasteConfirmed = true
            activeSendBtn = postPaste.sendButton ?? sendBtn
            break
        }
        usleep(200_000)
    }

    guard pasteConfirmed else {
        emit(CliResult(ok: false, action: "send", focused: true, sent: false, sessionId: targetSid, title: title, error: "提示词未能成功粘贴到 Qoder 输入框（粘贴后内容未变化），请从页面下方复制提示词手动粘贴"), exitCode: 1)
    }

    if let readyBtn = activeSendBtn, isEnabled(readyBtn) {
        _ = press(readyBtn)
    } else {
        sendKey(0x24) // Return
    }
    usleep(320_000)
    // Verify composer actually cleared; if text still remains, click send button center or press Return
    let afterClick = scanQoder(axApp)
    if let postComp = afterClick.composer, readComposerText(postComp).count > 10 {
        if let stillBtn = afterClick.sendButton, let pt = elementCenter(stillBtn) {
            clickPoint(pt)
        } else {
            sendKey(0x24)
        }
        usleep(320_000)
    }

    // Wait up to 3.5s for newly created session UUID to appear in webArea URL or taskLinks
    var resolvedSid = targetSid
    if created || resolvedSid == nil {
        for _ in 0..<12 {
            usleep(300_000)
            let afterScan = scanQoder(axApp)
            if let activeSid = extractSessionId(from: afterScan.webAreaUrl), !beforeIds.contains(activeSid) {
                resolvedSid = activeSid
                break
            }
            if let newLink = afterScan.taskLinks.first(where: { sid in
                guard let id = sid.sessionId else { return false }
                return !beforeIds.contains(id)
            }) {
                resolvedSid = newLink.sessionId
                break
            }
            if let activeSid = extractSessionId(from: afterScan.webAreaUrl), resolvedSid == nil {
                resolvedSid = activeSid
            }
        }
    }

    emit(CliResult(ok: true, action: "send", focused: true, sent: true, created: created, sessionId: resolvedSid, title: title))
}

emit(CliResult(ok: false, action: cmd, error: "不支持的子命令：\(cmd)"), exitCode: 1)
