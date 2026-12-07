import Foundation
import Security

// Fixed origin and service. This command runs before AppKit starts and is only
// called through pipes by the local bridge; credentials never enter arguments.
enum GatewayCredentials {
    static func handleCommand() -> Bool {
        let args = CommandLine.arguments
        guard args.count == 3, args[1] == "--gateway-credential" else { return false }
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: "com.caimin.iteration-workbench.gateway",
                                    kSecAttrAccount as String: "http://api.cubeboot.com:8080"]
        func output(_ value: Any) {
            if let data = try? JSONSerialization.data(withJSONObject: value) { FileHandle.standardOutput.write(data) }
        }
        switch args[2] {
        case "read":
            var lookup = query; lookup[kSecReturnData as String] = true; lookup[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(lookup as CFDictionary, &result)
            if status == errSecItemNotFound { output(["configured": false]); return true }
            guard status == errSecSuccess, let data = result as? Data,
                  let value = try? JSONSerialization.jsonObject(with: data) else { output(["error": "无法读取网关登录凭据。"]); return true }
            output(value)
        case "store":
            let data = FileHandle.standardInput.readDataToEndOfFile()
            guard data.count <= 32768,
                  let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let token = input["refreshToken"] as? String, !token.isEmpty, token.utf8.count <= 16384,
                  let userID = input["userID"] as? Int, userID > 0,
                  let saved = try? JSONSerialization.data(withJSONObject: ["refreshToken": token, "userID": userID, "configured": true]) else {
                output(["error": "网关登录凭据格式不正确。"]); return true
            }
            var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: saved] as CFDictionary)
            if status == errSecItemNotFound {
                var insert = query; insert[kSecValueData as String] = saved
                insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                insert[kSecAttrSynchronizable as String] = false
                status = SecItemAdd(insert as CFDictionary, nil)
            }
            output(status == errSecSuccess ? ["saved": true] : ["error": "无法保存网关登录凭据。"])
        default: output(["error": "不支持的凭据操作。"])
        }
        return true
    }
}
