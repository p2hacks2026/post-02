// iPhone向けのレポートと設定の仮画面。同期や操作の実装は今後追加する。

#if os(iOS)
import SwiftUI

struct CompanionHomeView: View {
    var body: some View {
        TabView {
            NavigationStack {
                ContentUnavailableView(
                    "記録はまだありません",
                    systemImage: "chart.bar",
                    description: Text("Macとの同期を実装すると、記録がある直近5日間の傾向をここで確認できます。")
                )
                .navigationTitle("レポート")
            }
            .tabItem { Label("レポート", systemImage: "chart.bar") }

            NavigationStack {
                List {
                    Section("Macとの連携") {
                        LabeledContent("記録の同期", value: "準備中")
                    }
                    Section("Apple Watch") {
                        LabeledContent("休憩・瞬きの通知", value: "準備中")
                    }
                }
                .navigationTitle("設定")
            }
            .tabItem { Label("設定", systemImage: "gearshape") }
        }
    }
}

#Preview {
    CompanionHomeView()
}
#endif
