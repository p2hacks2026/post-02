// アプリの入口。Macでは計測画面、iPhoneではレポートと設定を開く。

import SwiftUI

@main struct MyApp: App {
    var body: some Scene {
        WindowGroup {
            #if os(iOS)
            iPhoneRootView()
            #else
            ContentView()
            #endif
        }
    }
}
