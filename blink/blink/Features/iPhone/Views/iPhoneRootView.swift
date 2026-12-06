import SwiftUI

struct iPhoneRootView: View {
    @StateObject private var store = iPhoneStore()
    @State private var selectedTab: iPhoneTab = .home

    var body: some View {
        ZStack(alignment: .bottom) {
            iPhoneTheme.background
                .ignoresSafeArea()

            Group {
                switch selectedTab {
                case .home:
                    HomeView(store: store)
                case .report:
                    NavigationStack {
                        ReportView(store: store, selectedTab: $selectedTab)
                    }
                case .settings:
                    SettingsView(store: store, selectedTab: $selectedTab)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            FloatingTabBar(selectedTab: $selectedTab)
        }
    }
}

#Preview {
    iPhoneRootView()
}
