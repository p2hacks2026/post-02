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
