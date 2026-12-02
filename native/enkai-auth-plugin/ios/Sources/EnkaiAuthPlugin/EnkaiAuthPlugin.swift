import Foundation
import AuthenticationServices
import Capacitor

@objc(EnkaiAuthPlugin)
public class EnkaiAuthPlugin: CAPPlugin, CAPBridgedPlugin, ASWebAuthenticationPresentationContextProviding {
    public let identifier = "EnkaiAuthPlugin"
    public let jsName = "EnkaiAuth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise)
    ]
    private var session: ASWebAuthenticationSession?

    @objc public func start(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw),
              url.scheme == "https", let host = url.host,
              ["accounts.google.com", "login.microsoftonline.com"].contains(host),
              url.user == nil, url.password == nil, url.port == nil || url.port == 443,
              let scheme = call.getString("callbackScheme"),
              scheme.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              scheme == "enkai" || scheme == "msauth.com.kinhai.enkai.beta" ||
                scheme.range(of: #"^com\.googleusercontent\.apps\.[0-9]+-[a-z0-9]+$"#, options: .regularExpression) != nil
        else {
            call.reject("Sign-in didn't finish. Try again.", "failed")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.session == nil,
                  self.bridge?.viewController?.view.window != nil else {
                call.reject("Sign-in didn't finish. Try again.", "failed")
                return
            }
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] callback, error in
                DispatchQueue.main.async {
                    self?.session = nil
                    if let error = error {
                        let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
                        call.reject("Sign-in didn't finish. Try again.", cancelled ? "cancelled" : "failed")
                    } else if let callback = callback {
                        call.resolve(["url": callback.absoluteString])
                    } else {
                        call.reject("Sign-in didn't finish. Try again.", "failed")
                    }
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            self.session = session
            if !session.start() {
                self.session = nil
                call.reject("Sign-in didn't finish. Try again.", "failed")
            }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        return bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }
}
