import Foundation

@main
struct CredentialHelperMain {
    static func main() {
        if !GatewayCredentials.handleCommand() { exit(1) }
    }
}
