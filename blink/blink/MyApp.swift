import SwiftUI

@main struct MyApp: App {
    var body: some Scene {
        WindowGroup {
            #if os(iOS)
            CompanionHomeView()
            #else
            ContentView()
            #endif
        }
    }
}
